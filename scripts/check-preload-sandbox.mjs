#!/usr/bin/env node
/**
 * Sandbox check for the renderer preload bundle (apps/electron/dist/bootstrap-preload.cjs).
 *
 * The main and Crafty windows run with `sandbox: true`. A sandboxed preload can `require` only
 * `electron` plus a few polyfilled built-ins; any other `require` throws when the preload
 * loads, and the window ends up without `window.electronAPI`. The preload must also not
 * be built for Node (`--platform=node` would leave `require("node:crypto")` in the output
 * without a build error), so it is bundled with `--platform=browser` and this script checks
 * the result.
 *
 * Plain Node (no Bun APIs) so every build path, including the Windows one, can run it:
 *   node scripts/check-preload-sandbox.mjs apps/electron/dist/bootstrap-preload.cjs
 */

import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

/** Modules a sandboxed preload may require (Electron's sandbox polyfills). */
export const SANDBOX_ALLOWED_REQUIRES = ['electron', 'events', 'timers', 'url']

/** True when `pattern` matches on a line outside a comment (bundles keep their source comments). */
function hasCodeMatch(source, pattern) {
  for (const line of source.split('\n')) {
    const match = pattern.exec(line)
    if (!match) continue
    const trimmed = line.trimStart()
    if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) continue
    if (line.slice(0, match.index).includes('//')) continue
    return true
  }
  return false
}

/**
 * Every module the bundle would `require` that a sandboxed preload cannot load.
 * Dynamic requires (non-literal argument), `import()` and `require.resolve` count too: they
 * cannot be checked, or cannot run in a sandboxed preload.
 */
export function findDisallowedRequires(source) {
  const disallowed = new Set()
  const literal = /\b(?:__)?require\s*\(\s*(["'`])([^"'`]*)\1\s*\)/g
  for (const match of source.matchAll(literal)) {
    const specifier = match[2].replace(/^node:/, '')
    const allowed = SANDBOX_ALLOWED_REQUIRES.includes(specifier) && !match[2].startsWith('node:')
    if (!allowed) disallowed.add(match[2])
  }
  const dynamic = /\b(?:__)?require\s*\(\s*(?!["'`])[^\s)]/
  if (dynamic.test(source)) disallowed.add('<dynamic require>')
  // `import()` is a module load too (a sandboxed preload cannot do it), and so is require.resolve
  if (hasCodeMatch(source, /(?<![\w$.])import\s*\(/)) disallowed.add('<dynamic import()>')
  if (/\brequire\s*\.\s*resolve\b/.test(source)) disallowed.add('<require.resolve>')
  return [...disallowed].sort()
}

/** Throws with the offending modules when the preload at `path` is not sandbox-safe. */
export function assertSandboxSafePreload(path) {
  const bad = findDisallowedRequires(readFileSync(path, 'utf8'))
  if (bad.length > 0) {
    throw new Error(
      `${path} requires modules a sandboxed preload cannot load: ${bad.join(', ')}. ` +
      `Allowed: ${SANDBOX_ALLOWED_REQUIRES.join(', ')}. Move Node-dependent code to the main process ` +
      `(apps/electron/src/main/renderer-transport/).`,
    )
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const files = process.argv.slice(2)
  if (files.length === 0) {
    console.error('usage: check-preload-sandbox.mjs <preload.cjs> [...]')
    process.exit(2)
  }
  try {
    for (const file of files) {
      assertSandboxSafePreload(file)
      console.log(`✅ ${file}: only sandbox-safe requires`)
    }
  } catch (err) {
    console.error(`❌ ${err instanceof Error ? err.message : err}`)
    process.exit(1)
  }
}
