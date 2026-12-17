/**
 * The in-session CLI is `muskeg-hub`; `craft-agent` is a thin forwarder kept as a legacy alias.
 */
import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync, chmodSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'

const BIN_DIR = resolve(import.meta.dir, '../../../apps/electron/resources/bin')
const isWindows = process.platform === 'win32'

let tmp: string
let stubBun: string

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'cli-bin-alias-'))
  stubBun = join(tmp, 'stub-bun')
  writeFileSync(stubBun, '#!/bin/sh\necho "BUN:$*"\necho "JSON_ONLY:$CRAFT_CLI_JSON_ONLY"\n')
  chmodSync(stubBun, 0o755)
})

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true })
})

function run(script: string, args: string[], env: Record<string, string> = {}) {
  const result = Bun.spawnSync([script, ...args], {
    env: { PATH: process.env.PATH ?? '', CRAFT_BUN: stubBun, CRAFT_COMMANDS_ENTRY: '/entry/cli.ts', ...env },
  })
  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() }
}

describe('muskeg-hub / craft-agent bin scripts', () => {
  it('ships both shell scripts and both .cmd scripts', () => {
    for (const name of ['muskeg-hub', 'craft-agent', 'muskeg-hub.cmd', 'craft-agent.cmd']) {
      expect({ name, exists: existsSync(join(BIN_DIR, name)) }).toEqual({ name, exists: true })
    }
  })

  it.skipIf(isWindows)('the shell scripts are executable', () => {
    for (const name of ['muskeg-hub', 'craft-agent']) {
      // Owner execute bit only: the checkout's umask (e.g. 077) may strip group/other bits; git records 100755.
      expect({ name, executable: (statSync(join(BIN_DIR, name)).mode & 0o100) === 0o100 }).toEqual({ name, executable: true })
    }
  })

  it.skipIf(isWindows)('muskeg-hub runs the CLI entry with the arguments', () => {
    const { code, out } = run(join(BIN_DIR, 'muskeg-hub'), ['label', 'list', '--json', '{"a":1}'])
    expect(code).toBe(0)
    expect(out).toContain('BUN:run /entry/cli.ts label list --json {"a":1}')
    expect(out).toContain('JSON_ONLY:1')
  })

  it.skipIf(isWindows)('craft-agent forwards to muskeg-hub with the same arguments and environment', () => {
    const viaAlias = run(join(BIN_DIR, 'craft-agent'), ['source', 'list', 'two words'])
    const direct = run(join(BIN_DIR, 'muskeg-hub'), ['source', 'list', 'two words'])
    expect(viaAlias.code).toBe(0)
    expect(viaAlias.out).toBe(direct.out)
    expect(viaAlias.out).toContain('BUN:run /entry/cli.ts source list two words')
  })

  it.skipIf(isWindows)('craft-agent still forwards when invoked through a symlink', () => {
    const link = join(tmp, 'craft-agent-link')
    symlinkSync(join(BIN_DIR, 'craft-agent'), link)
    const { code, out } = run(link, ['skill', 'list'])
    expect(code).toBe(0)
    expect(out).toContain('BUN:run /entry/cli.ts skill list')
  })

  it('craft-agent.cmd is a copy of the muskeg-hub.cmd body (no `call`, so % and ^ in arguments are not re-expanded)', () => {
    const real = readFileSync(join(BIN_DIR, 'muskeg-hub.cmd'), 'utf-8')
    expect(real).toContain('run "%CRAFT_COMMANDS_BIN%" %*')
    const alias = readFileSync(join(BIN_DIR, 'craft-agent.cmd'), 'utf-8')
    expect(alias).not.toMatch(/^\s*call\b/im)
    expect(alias).not.toContain('muskeg-hub.cmd')
    expect(alias.toLowerCase()).toContain('legacy alias')
    // same executable lines as muskeg-hub.cmd, apart from the comment
    const code = (text: string) => text.split(/\r?\n/).filter(line => line.trim() && !/^\s*rem\b/i.test(line))
    expect(code(alias)).toEqual(code(real))
  })
})
