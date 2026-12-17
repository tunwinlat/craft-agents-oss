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

    it('does not compile user patterns that would auto-allow muskeg-hub', () => {
      const user = ['^muskeg-hub\\s.*', '^muskeg-hub\\b', '^(muskeg-hub)\\s', '^rg\\b']
      writeUserPermissions(workspaceRoot, user)
      writeUserPermissions(join(workspaceRoot, 'sources', 'linear'), ['^muskeg-hub\\s.*'])

      const sources = permissionsConfigCache.getMergedConfig(context()).readOnlyBashPatterns.map(p => p.source)
      expect(sources.some(s => s.includes('muskeg-hub'))).toBe(false)
      expect(sources).toContain('^rg\\b')
      expect(exploreAllows('muskeg-hub source list')).toBe(false)
      expect(askPrompts('muskeg-hub source list')).toBe(true)
    })

    it('keeps the bundled default.json free of muskeg-hub patterns', () => {
      const sources = permissionsConfigCache.getMergedConfig(context()).readOnlyBashPatterns.map(p => p.source)
      expect(sources.some(s => s.includes('muskeg-hub'))).toBe(false)
    })
  })
}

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

  it('flag off: user patterns that would allow craft-agent are not compiled', () => {
    process.env.CRAFT_FEATURE_CRAFT_AGENTS_CLI = '0'
    writeUserPermissions(workspaceRoot, ['^craft-agent\\b.*', '^(craft-agent)\\s', '^craft-agent\\s.*', '^rg\\b'])
    const sources = permissionsConfigCache.getMergedConfig(context()).readOnlyBashPatterns.map(p => p.source)
    expect(sources.some(s => s.includes('craft-agent'))).toBe(false)
    expect(sources).toContain('^rg\\b')
  })

  it('flag on: user craft-agent patterns still compile, user muskeg-hub patterns do not', () => {
    process.env.CRAFT_FEATURE_CRAFT_AGENTS_CLI = '1'
    writeUserPermissions(workspaceRoot, ['^muskeg-hub\\s.*', '^craft-agent\\b.*', '^(craft-agent)\\s'])
    const sources = permissionsConfigCache.getMergedConfig(context()).readOnlyBashPatterns.map(p => p.source)
    expect(sources).toContain('^craft-agent\\b.*')
    expect(sources).toContain('^(craft-agent)\\s')
    expect(sources.some(s => s.includes('muskeg-hub'))).toBe(false)
  })
})
