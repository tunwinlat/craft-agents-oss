/**
 * Source scan: every window in `src/main` that loads `bootstrap-preload.cjs` gets its webPreferences
 * from `buildRendererWebPreferences` (sandboxed, context-isolated, no Node), and nobody turns the
 * sandbox off next to that preload. A new window that copies the old inline options fails here.
 */

import { describe, expect, it } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

const MAIN = join(import.meta.dir, '..')

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return name === '__tests__' ? [] : sourceFiles(path)
    return /\.tsx?$/.test(name) ? [path] : []
  })
}

/** Lines of code only: comments mention the preload by name. */
function codeLines(text: string): Array<{ n: number; line: string }> {
  return text.split('\n')
    .map((line, i) => ({ n: i + 1, line }))
    .filter(({ line }) => { const t = line.trimStart(); return !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*') })
}

describe('windows that load bootstrap-preload.cjs', () => {
  const users = sourceFiles(MAIN)
    .map(path => ({ path, text: readFileSync(path, 'utf8') }))
    .filter(({ text }) => codeLines(text).some(({ line }) => line.includes('bootstrap-preload.cjs')))

  it('finds the main window and the Crafty window (the scan is not vacuous)', () => {
    expect(users.map(({ path }) => relative(MAIN, path)).sort()).toEqual(['crafty/controller.ts', 'window-manager.ts'])
  })

  for (const { path, text } of users) {
    const name = relative(MAIN, path)

    it(`${name}: takes the preload and its sandbox settings from buildRendererWebPreferences`, () => {
      for (const { line } of codeLines(text).filter(({ line }) => line.includes('bootstrap-preload.cjs'))) {
        expect(line).toMatch(/\.\.\.buildRendererWebPreferences\(join\(__dirname, 'bootstrap-preload\.cjs'\)\)/)
      }
      expect(text).toMatch(/from '\.{1,2}\/renderer-web-preferences'/)
    })

    it(`${name}: does not set sandbox, contextIsolation or nodeIntegration itself`, () => {
      const overrides = codeLines(text).filter(({ line }) => /\b(sandbox|nodeIntegration|contextIsolation)\s*:/.test(line))
      expect(overrides.map(({ n, line }) => `${name}:${n}: ${line.trim()}`)).toEqual([])
    })
  }

  it('no source file in main sets `sandbox: false` on a window with this preload', () => {
    expect(users.filter(({ text }) => text.includes('sandbox: false')).map(({ path }) => relative(MAIN, path))).toEqual([])
  })

  it('the helper itself is sandboxed', () => {
    const helper = readFileSync(join(MAIN, 'renderer-web-preferences.ts'), 'utf8')
    expect(helper).toContain('sandbox: true')
    expect(helper).toContain('contextIsolation: true')
    expect(helper).toContain('nodeIntegration: false')
    expect(helper).not.toContain('sandbox: false')
  })
})
