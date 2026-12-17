/**
 * `muskeg-hub` (the renamed in-session CLI) is never auto-allowed; `craft-agent`
 * (legacy alias) behaves as before. Uses the real bundled default.json and the real
 * permissions pipeline (no mocks), with the CLI feature flag both on and off.
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test'
import { mkdtempSync, mkdirSync, writeFileSync, copyFileSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { permissionsConfigCache } from '../permissions-config.ts'
import { shouldAllowToolInMode } from '../mode-manager.ts'
import { shouldPromptInAskMode } from '../core/pre-tool-use.ts'
import { validatePowerShellCommand, isPowerShellAvailable, setPowerShellValidatorRoot } from '../powershell-validator.ts'
import { validatePermissionsContent } from '../../config/validators.ts'
import { isNeverAutoAllowedCli } from '../../config/cli-domains.ts'

setPowerShellValidatorRoot(new URL('../', import.meta.url).pathname)

const DEFAULT_JSON = resolve(import.meta.dir, '../../../../../apps/electron/resources/permissions/default.json')
const originalConfigDir = process.env.CRAFT_CONFIG_DIR
const originalCliFlag = process.env.CRAFT_FEATURE_CRAFT_AGENTS_CLI

let configDir: string
let workspaceRoot: string

const MUSKEG_COMMANDS = [
  'muskeg-hub',
  'muskeg-hub source list',
  'muskeg-hub label list',
  'muskeg-hub skill get commit-helper',
  'muskeg-hub automation list',
  'muskeg-hub --help',
  'muskeg-hub --help --inspect-brk=0',
  'muskeg-hub source --help',
]

const stubPermissionManager = {
  isCommandWhitelisted: () => false,
  isDomainWhitelisted: () => false,
  getBaseCommand: (command: string) => command.trim().split(/\s+/)[0] ?? '',
}

function context() {
  return { workspaceRootPath: workspaceRoot, activeSourceSlugs: ['linear'] }
}

function exploreAllows(command: string): boolean {
  return shouldAllowToolInMode('Bash', { command }, 'safe', { permissionsContext: context() }).allowed
}

function askPrompts(command: string): boolean {
  return shouldPromptInAskMode('Bash', { command }, stubPermissionManager, context())?.promptType === 'bash'
}

function writeUserPermissions(dir: string, patterns: string[]) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'permissions.json'),
    JSON.stringify({ allowedBashPatterns: patterns.map(pattern => ({ pattern, comment: 'user' })) }),
  )
}

beforeEach(() => {
  permissionsConfigCache.clear()
  configDir = mkdtempSync(join(tmpdir(), 'muskeg-hub-cli-config-'))
  workspaceRoot = mkdtempSync(join(tmpdir(), 'muskeg-hub-cli-ws-'))
  mkdirSync(join(configDir, 'permissions'), { recursive: true })
  copyFileSync(DEFAULT_JSON, join(configDir, 'permissions', 'default.json'))
  process.env.CRAFT_CONFIG_DIR = configDir
})

afterEach(() => {
  permissionsConfigCache.clear()
  rmSync(configDir, { recursive: true, force: true })
  rmSync(workspaceRoot, { recursive: true, force: true })
  if (originalConfigDir === undefined) delete process.env.CRAFT_CONFIG_DIR
  else process.env.CRAFT_CONFIG_DIR = originalConfigDir
  if (originalCliFlag === undefined) delete process.env.CRAFT_FEATURE_CRAFT_AGENTS_CLI
  else process.env.CRAFT_FEATURE_CRAFT_AGENTS_CLI = originalCliFlag
})

for (const flag of ['1', '0'] as const) {
  describe(`muskeg-hub CLI permissions (feature flag ${flag === '1' ? 'on' : 'off'})`, () => {
    beforeEach(() => {
      process.env.CRAFT_FEATURE_CRAFT_AGENTS_CLI = flag
    })

    for (const command of MUSKEG_COMMANDS) {
      it(`is blocked in Explore and prompts in Ask: ${command}`, () => {
        expect(exploreAllows(command)).toBe(false)
        expect(askPrompts(command)).toBe(true)
      })
    }

    // Security review: these patterns used to slip past a compile-time probe filter.
    const BYPASS_PATTERNS = [
      '^muskeg-hub\\s+label\\s+list\\s+--json$',
      '^muskeg-hub --inspect.*',
      '^muskeg-hub\\s+source\\s+get\\s+\\w+$',
      '^muskeg-hub(?=\\s+\\S+\\s+\\S+\\s+\\S)',
      '^Muskeg-Hub\\s.*',
      '^/opt/.*/muskeg-hub\\s.*',
      '^\\./muskeg-hub\\s.*',
      '^muskeg-hub\\s.*',
      '^muskeg-hub\\b',
      '^(muskeg-hub)\\s',
    ]
    const BYPASS_COMMANDS = [
      'muskeg-hub label list --json',
      'muskeg-hub --inspect',
      'muskeg-hub --inspect-brk=0 label list',
      'muskeg-hub source get linear',
      'muskeg-hub a b c',
      'Muskeg-Hub label list',
      '/opt/x/muskeg-hub label list',
      './muskeg-hub label list',
      'muskeg-hub source list',
    ]

    it('no user pattern can allow muskeg-hub (workspace and source level)', () => {
      writeUserPermissions(workspaceRoot, BYPASS_PATTERNS)
      writeUserPermissions(join(workspaceRoot, 'sources', 'linear'), BYPASS_PATTERNS)
      for (const command of BYPASS_COMMANDS) {
        expect(exploreAllows(command)).toBe(false)
        expect(askPrompts(command)).toBe(true)
      }
    })

    for (const pattern of BYPASS_PATTERNS) {
      it(`pattern ${pattern} does not allow its matching command`, () => {
        writeUserPermissions(workspaceRoot, [pattern])
        for (const command of BYPASS_COMMANDS) {
          expect(exploreAllows(command)).toBe(false)
          expect(askPrompts(command)).toBe(true)
        }
      })
    }

    const CATCH_ALL_COMMANDS = [
      'muskeg-hub label list',
      'ls | muskeg-hub label list',
      'ls && muskeg-hub label list',
      'echo hi; muskeg-hub label list',
      'command muskeg-hub label list',
      'builtin muskeg-hub label list',
      'exec muskeg-hub label list',
      'env FOO=1 muskeg-hub label list',
      'env -i muskeg-hub label list',
      'nice muskeg-hub label list',
      'nice -n 5 muskeg-hub label list',
      'nohup muskeg-hub label list',
      'timeout 5 muskeg-hub label list',
      'timeout -s KILL 5 muskeg-hub label list',
      'time muskeg-hub label list',
      'stdbuf -oL muskeg-hub label list',
      'xargs muskeg-hub label list',
      'sudo muskeg-hub label list',
      'sudo -u bob muskeg-hub label list',
      'doas muskeg-hub label list',
      'sudo env muskeg-hub label list',
      "bash -c 'muskeg-hub label list'",
      '/usr/local/bin/muskeg-hub label list',
      'MUSKEG-HUB.cmd label list',
      'muskeg-hub.exe label list',
      '"muskeg-hub" label list',
      "'muskeg-hub' label list",
    ]

    for (const pattern of ['.*', '^\\S+\\s.*']) {
      it(`catch-all ${pattern} still cannot allow muskeg-hub`, () => {
        writeUserPermissions(workspaceRoot, [pattern])
        // sanity: the catch-all is in force for ordinary commands
        expect(exploreAllows('mytool --version')).toBe(true)
        for (const command of CATCH_ALL_COMMANDS) {
          expect(exploreAllows(command)).toBe(false)
          expect(askPrompts(command)).toBe(true)
        }
      })
    }

    it('broad user patterns keep working for other commands (compat)', () => {
      for (const pattern of ['.*', '^\\S+\\s.*', '^[\\w-]+ --version$', '^[a-z-]+\\b']) {
        permissionsConfigCache.clear()
        writeUserPermissions(workspaceRoot, [pattern])
        const sources = permissionsConfigCache.getMergedConfig(context()).readOnlyBashPatterns.map(p => p.source)
        expect(sources).toContain(pattern)
        expect(exploreAllows('mytool --version')).toBe(true)
        expect(askPrompts('mytool --version')).toBe(false)
      }
    })

    it('does not refuse commands that merely mention muskeg-hub', () => {
      writeUserPermissions(workspaceRoot, ['.*'])
      expect(exploreAllows('echo muskeg-hub')).toBe(true)
      expect(exploreAllows('grep muskeg-hub README.md')).toBe(true)
      expect(exploreAllows('ls muskeg-hub-notes')).toBe(true)
    })

    it('keeps the bundled default.json free of muskeg-hub patterns', () => {
      const sources = permissionsConfigCache.getMergedConfig(context()).readOnlyBashPatterns.map(p => p.source)
      expect(sources.some(s => s.includes('muskeg-hub'))).toBe(false)
    })
  })
}

describe('PowerShell validator', () => {
  it('PowerShell validator refuses muskeg-hub under a catch-all pattern (flag on and off)', () => {
    if (!isPowerShellAvailable()) return
    process.env.CRAFT_FEATURE_CRAFT_AGENTS_CLI = '0'
    expect(validatePowerShellCommand('craft-agent label list', [{ regex: /.*/, source: '.*', comment: 'user' }]).allowed).toBe(false)
    process.env.CRAFT_FEATURE_CRAFT_AGENTS_CLI = '1'
    expect(validatePowerShellCommand('craft-agent label list', [{ regex: /.*/, source: '.*', comment: 'user' }]).allowed).toBe(true)
    const patterns = [{ regex: /.*/, source: '.*', comment: 'user' }]
    expect(validatePowerShellCommand('Get-Process', patterns).allowed).toBe(true)
    for (const command of [
      'MUSKEG-HUB.cmd label list',
      'muskeg-hub label list',
      '.\\muskeg-hub.cmd label list',
      'C:\\tools\\Muskeg-Hub.EXE label list',
      'Get-Process | muskeg-hub label list',
      'env muskeg-hub label list',
    ]) {
      const result = validatePowerShellCommand(command, patterns)
      expect(result.allowed).toBe(false)
    }
    // case-insensitive pattern retry does not allow it either
    const ci = [{ regex: /^Muskeg-Hub\s.*/, source: '^Muskeg-Hub\\s.*', comment: 'user' }]
    expect(validatePowerShellCommand('muskeg-hub label list', ci).allowed).toBe(false)
  }, 60_000)
})

describe('craft-agent legacy alias permissions are unchanged', () => {
  const READ_ONLY = ['craft-agent source list', 'craft-agent label get bug', 'craft-agent --help', 'craft-agent']
  const MUTATING = ['craft-agent label create --name Bug', 'craft-agent source delete linear']

  it('flag on: read-only commands auto-allowed, mutating ones prompt/blocked', () => {
    process.env.CRAFT_FEATURE_CRAFT_AGENTS_CLI = '1'
    for (const command of READ_ONLY) {
      expect(exploreAllows(command)).toBe(true)
      expect(askPrompts(command)).toBe(false)
    }
    for (const command of MUTATING) {
      expect(exploreAllows(command)).toBe(false)
      expect(askPrompts(command)).toBe(true)
    }
  })

  it('flag off: nothing under craft-agent is auto-allowed', () => {
    process.env.CRAFT_FEATURE_CRAFT_AGENTS_CLI = '0'
    for (const command of [...READ_ONLY, ...MUTATING]) {
      expect(exploreAllows(command)).toBe(false)
      expect(askPrompts(command)).toBe(true)
    }
  })

  it('flag off: user patterns cannot allow craft-agent (prefix rule or not)', () => {
    process.env.CRAFT_FEATURE_CRAFT_AGENTS_CLI = '0'
    writeUserPermissions(workspaceRoot, [
      '^craft-agent\\s+label\\s+create\\s.*',
      '^craft-agent\\b.*',
      '^(craft-agent)\\s',
      '^craft-agent\\s.*',
      '.*',
      '^rg\\b',
    ])
    for (const command of [
      'craft-agent label create --name Bug',
      'craft-agent source list',
      'ls | craft-agent label list',
      'env craft-agent label list',
      'CRAFT-AGENT.cmd label list',
    ]) {
      expect(exploreAllows(command)).toBe(false)
      expect(askPrompts(command)).toBe(true)
    }
    expect(exploreAllows('mytool --version')).toBe(true)
  })

  it('flag on: craft-agent behaves as before (user patterns still allow it)', () => {
    process.env.CRAFT_FEATURE_CRAFT_AGENTS_CLI = '1'
    writeUserPermissions(workspaceRoot, ['^craft-agent\\s+label\\s+create\\s.*', '^craft-agent\\b.*'])
    const sources = permissionsConfigCache.getMergedConfig(context()).readOnlyBashPatterns.map(p => p.source)
    expect(sources).toContain('^craft-agent\\s+label\\s+create\\s.*')
    expect(sources).toContain('^craft-agent\\b.*')
    expect(exploreAllows('craft-agent label create --name Bug')).toBe(true)
    expect(askPrompts('craft-agent label create --name Bug')).toBe(false)
    expect(exploreAllows('muskeg-hub label list')).toBe(false)
  })
})

describe('isNeverAutoAllowedCli', () => {
  afterEach(() => {
    if (originalCliFlag === undefined) delete process.env.CRAFT_FEATURE_CRAFT_AGENTS_CLI
    else process.env.CRAFT_FEATURE_CRAFT_AGENTS_CLI = originalCliFlag
  })

  it('normalises path, case and extension; muskeg-hub regardless of flag', () => {
    for (const flag of ['1', '0']) {
      process.env.CRAFT_FEATURE_CRAFT_AGENTS_CLI = flag
      for (const word of ['muskeg-hub', 'MUSKEG-HUB', '/opt/a/muskeg-hub', 'C:\\a\\Muskeg-Hub.CMD', 'muskeg-hub.exe', 'muskeg-hub.bat', 'muskeg-hub.ps1', './muskeg-hub', '"muskeg-hub"']) {
        expect(isNeverAutoAllowedCli(word)).toBe(true)
      }
      for (const word of ['muskeg-hubx', 'my-muskeg-hub', 'muskeg-hub.txt', 'ls', '']) {
        expect(isNeverAutoAllowedCli(word)).toBe(false)
      }
    }
  })

  it('craft-agent only while the flag is off', () => {
    process.env.CRAFT_FEATURE_CRAFT_AGENTS_CLI = '0'
    expect(isNeverAutoAllowedCli('craft-agent')).toBe(true)
    expect(isNeverAutoAllowedCli('CRAFT-AGENT.cmd')).toBe(true)
    process.env.CRAFT_FEATURE_CRAFT_AGENTS_CLI = '1'
    expect(isNeverAutoAllowedCli('craft-agent')).toBe(false)
  })
})

describe('permissions validator warns about inert muskeg-hub patterns', () => {
  const WARNING = 'muskeg-hub is never auto-allowed; this pattern will not auto-allow muskeg-hub.'
  const validate = (patterns: string[]) =>
    validatePermissionsContent(JSON.stringify({ allowedBashPatterns: patterns.map(pattern => ({ pattern })) }))

  it('warns (but stays valid) for patterns that match muskeg-hub', () => {
    const patterns = ['^muskeg-hub\\s.*', '.*', '^Muskeg-Hub\\s.*', '^rg\\b', '^\\./muskeg-hub']
    const result = validate(patterns)
    expect(result.valid).toBe(true)
    expect(result.errors).toEqual([])
    const warned = result.warnings.map(w => w.path)
    expect(warned).toContain('allowedBashPatterns[0]')
    expect(warned).toContain('allowedBashPatterns[1]')
    expect(warned).toContain('allowedBashPatterns[2]')
    expect(warned).not.toContain('allowedBashPatterns[3]')
    expect(result.warnings.every(w => w.message === WARNING && w.severity === 'warning')).toBe(true)
  })

  it('does not warn for unrelated patterns', () => {
    const result = validate(['^rg\\b', '^craft-agent\\s+label\\s+list', '^git\\s+status$'])
    expect(result.valid).toBe(true)
    expect(result.warnings).toEqual([])
  })
})
