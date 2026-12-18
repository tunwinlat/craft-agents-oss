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

describe('every view in src/main is sandboxed (#116)', () => {
  const files = sourceFiles(MAIN).map(path => ({ path, text: readFileSync(path, 'utf8') }))

  it('no source file in main sets `sandbox: false`', () => {
    const hits = files.flatMap(({ path, text }) =>
      codeLines(text)
        .filter(({ line }) => /\bsandbox\s*:\s*false\b/.test(line))
        .map(({ n }) => `${relative(MAIN, path)}:${n}`))
    expect(hits).toEqual([])
  })

  /** The `webPreferences: { ... }` object literal that contains `needle`, found by brace matching. */
  function webPreferencesAround(text: string, needle: string): string | null {
    const at = text.indexOf(needle)
    if (at < 0) return null
    const start = text.lastIndexOf('webPreferences: {', at)
    if (start < 0) return null
    let depth = 0
    for (let i = text.indexOf('{', start); i < text.length; i++) {
      if (text[i] === '{') depth++
      else if (text[i] === '}' && --depth === 0) return text.slice(start, i + 1)
    }
    return null
  }

  it('the browser-pane toolbar view loads its preload sandboxed, isolated and without Node', () => {
    const manager = files.find(({ path }) => relative(MAIN, path) === 'browser-pane-manager.ts')!
    const prefs = webPreferencesAround(manager.text, "browser-toolbar-preload.cjs")
    expect(prefs).not.toBeNull()
    expect(prefs).toMatch(/\bsandbox:\s*true\b/)
    expect(prefs).toMatch(/\bcontextIsolation:\s*true\b/)
    expect(prefs).toMatch(/\bnodeIntegration:\s*false\b/)
  })

  it('every `new BrowserView` / `new BrowserWindow` in browser-pane-manager.ts sets sandbox: true', () => {
    const manager = files.find(({ path }) => relative(MAIN, path) === 'browser-pane-manager.ts')!
    const constructions = manager.text.match(/new Browser(?:View|Window)\(\{/g) ?? []
    const sandboxed = manager.text.match(/\bsandbox:\s*true\b/g) ?? []
    expect(constructions.length).toBeGreaterThanOrEqual(4)
    expect(sandboxed.length).toBeGreaterThanOrEqual(constructions.length)
  })
})
