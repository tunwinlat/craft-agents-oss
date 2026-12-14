/**
 * Fails if a built Electron bundle contains a baked-in Sentry DSN / ingest URL.
 *
 * The main-process DSN comes from SENTRY_ELECTRON_INGEST_URL at build time
 * (scripts/electron-build-main.ts defines it into dist/main.cjs). Muskeg Hub builds must
 * not send crash reports to upstream's Sentry project, so CI and release builds run with
 * that variable unset and this check proves the result.
 *
 * Usage: bun run scripts/check-bundle-telemetry.ts [file-or-dir ...]
 *        (default: apps/electron/dist/main.cjs)
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'fs'
import { join, resolve } from 'path'

const ROOT = resolve(import.meta.dir, '..')
const DEFAULT_TARGETS = [join(ROOT, 'apps/electron/dist/main.cjs')]

// A Sentry DSN looks like https://<public key>@<org>.ingest[.<region>].sentry.io/<project id>;
// self-hosted ones still use the /api/<id>/ envelope path. Match either shape.
const PATTERNS: RegExp[] = [
  /https?:\/\/[0-9a-f]{16,}@[^\s"'`]+\/\d+/i,
  /[a-z0-9.-]*ingest[a-z0-9.-]*\.sentry\.io/i,
]

function collect(target: string): string[] {
  if (!existsSync(target)) return []
  if (statSync(target).isFile()) return [target]
  return readdirSync(target, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && /\.(c?js|mjs)$/.test(e.name))
    .map((e) => join(e.parentPath, e.name))
}

const targets = process.argv.slice(2).map((p) => resolve(p))
const files = (targets.length ? targets : DEFAULT_TARGETS).flatMap(collect)
if (files.length === 0) {
  console.error('check-bundle-telemetry: nothing to scan (build first, e.g. bun run electron:build:main)')
  process.exit(2)
}

let failed = false
for (const file of files) {
  const text = readFileSync(file, 'utf8')
  for (const pattern of PATTERNS) {
    const match = text.match(pattern)
    if (match) {
      failed = true
      console.error(`check-bundle-telemetry: ${file} contains a Sentry ingest URL (${match[0].slice(0, 12)}…)`)
    }
  }
}
if (failed) process.exit(1)
console.log(`check-bundle-telemetry: ${files.length} file(s) clean, no Sentry ingest URL baked in`)
