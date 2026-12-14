import { describe, expect, it } from 'bun:test'
import { lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  applyAppIdentity,
  decideUserDataDir,
  findDeepLinkArg,
  getDeepLinkSchemesToRegister,
  lstatPathKind,
  shouldClaimLegacyScheme,
  type IdentityApp,
  type UserDataDecisionInput,
} from '../app-identity'
import { getAppDeepLinkSchemes } from '@craft-agent/shared/branding'

function withAppData(fn: (appData: string) => void): void {
  const appData = mkdtempSync(join(tmpdir(), 'muskeg-appdata-'))
  try {
    fn(appData)
  } finally {
    rmSync(appData, { recursive: true, force: true })
  }
}

function packagedInput(appData: string, overrides: Partial<UserDataDecisionInput> = {}): UserDataDecisionInput {
  return {
    isPackaged: true,
    hasUserDataSwitch: false,
    appDataDir: appData,
    currentUserDataDir: join(appData, 'Craft Agents'),
    lstat: lstatPathKind(lstatSync),
    ...overrides,
  }
}

describe('decideUserDataDir', () => {
  it('keeps using a legacy-only Craft Agents folder in place', () => {
    withAppData((appData) => {
      mkdirSync(join(appData, 'Craft Agents'))
      expect(decideUserDataDir(packagedInput(appData))).toEqual({ dir: join(appData, 'Craft Agents'), source: 'legacy' })
    })
  })

  it('prefers Muskeg Hub when both folders exist', () => {
    withAppData((appData) => {
      mkdirSync(join(appData, 'Craft Agents'))
      mkdirSync(join(appData, 'Muskeg Hub'))
      expect(decideUserDataDir(packagedInput(appData))).toEqual({ dir: join(appData, 'Muskeg Hub'), source: 'current' })
    })
  })

  it('starts in Muskeg Hub when neither exists', () => {
    withAppData((appData) => {
      expect(decideUserDataDir(packagedInput(appData))).toEqual({ dir: join(appData, 'Muskeg Hub'), source: 'new' })
    })
  })

  it('treats a dangling Muskeg Hub symlink as existing (never falls back to legacy)', () => {
    withAppData((appData) => {
      mkdirSync(join(appData, 'Craft Agents'))
      symlinkSync(join(appData, 'does-not-exist'), join(appData, 'Muskeg Hub'))
      expect(decideUserDataDir(packagedInput(appData))).toEqual({ dir: join(appData, 'Muskeg Hub'), source: 'current' })
    })
  })

  it('ignores a legacy folder that is a symlink', () => {
    withAppData((appData) => {
      mkdirSync(join(appData, 'elsewhere'))
      symlinkSync(join(appData, 'elsewhere'), join(appData, 'Craft Agents'))
      expect(decideUserDataDir(packagedInput(appData))).toEqual({ dir: join(appData, 'Muskeg Hub'), source: 'new' })
    })
  })

  it('ignores a legacy path that is a file', () => {
    expect(decideUserDataDir(packagedInput('/appdata', {
      lstat: (p) => (p === join('/appdata', 'Craft Agents') ? { isDirectory: false, isSymbolicLink: false } : null),
    })).source).toBe('new')
  })

  it('leaves Electron alone in dev, with CRAFT_APP_NAME, or with --user-data-dir', () => {
    const current = '/appdata/dev-profile'
    const lstat = () => ({ isDirectory: true, isSymbolicLink: false })
    for (const overrides of [{ isPackaged: false }, { appNameOverride: 'Muskeg Hub [1]' }, { hasUserDataSwitch: true }]) {
      expect(decideUserDataDir(packagedInput('/appdata', { currentUserDataDir: current, lstat, ...overrides })))
        .toEqual({ dir: current, source: 'default' })
    }
  })

  it('never creates anything on disk', () => {
    withAppData((appData) => {
      decideUserDataDir(packagedInput(appData))
      expect(lstatPathKind(lstatSync)(join(appData, 'Muskeg Hub'))).toBeNull()
      expect(lstatPathKind(lstatSync)(join(appData, 'Craft Agents'))).toBeNull()
    })
  })
})

function fakeApp(paths: { appData: string; userData: string }, isPackaged = true) {
  const calls: string[] = []
  const app: IdentityApp = {
    isPackaged,
    commandLine: { hasSwitch: () => false },
    setName: (name) => { calls.push(`setName:${name}`) },
    getPath: (name) => paths[name],
    setPath: (_name, path) => { calls.push(`setPath:${path}`); paths.userData = path },
    setAppUserModelId: (id) => { calls.push(`aumid:${id}`) },
  }
  return { app, calls }
}

describe('applyAppIdentity', () => {
  it('calls setName, then setPath(userData), then the AppUserModelID', () => {
    withAppData((appData) => {
      mkdirSync(join(appData, 'Craft Agents'))
      const { app, calls } = fakeApp({ appData, userData: join(appData, 'Muskeg Hub') })
      const decision = applyAppIdentity(app, { env: {}, platform: 'win32', lstat: lstatPathKind(lstatSync) })
      expect(decision.source).toBe('legacy')
      expect(calls).toEqual([
        'setName:Muskeg Hub',
        `setPath:${join(appData, 'Craft Agents')}`,
        'aumid:ca.pocotech.muskeg-hub',
      ])
    })
  })

  it('honours CRAFT_APP_NAME and leaves userData alone', () => {
    const { app, calls } = fakeApp({ appData: '/appdata', userData: '/appdata/x' })
    applyAppIdentity(app, { env: { CRAFT_APP_NAME: 'Muskeg Hub [2]' }, platform: 'linux', lstat: () => null })
    expect(calls).toEqual(['setName:Muskeg Hub [2]'])
  })

  it('does not call setPath when Electron already points at the chosen folder', () => {
    const { app, calls } = fakeApp({ appData: '/appdata', userData: join('/appdata', 'Muskeg Hub') })
    applyAppIdentity(app, { env: {}, platform: 'darwin', lstat: () => null })
    expect(calls).toEqual(['setName:Muskeg Hub'])
  })

  it('keeps the pre-rename userData folder for unpackaged runs', () => {
    // Model Electron: until setPath is called, userData follows the app name.
    const calls: string[] = []
    let name = '@craft-agent/electron'
    let pinned: string | undefined
    const app: IdentityApp = {
      isPackaged: false,
      commandLine: { hasSwitch: () => false },
      setName: (n) => { calls.push(`setName:${n}`); name = n },
      getPath: (p) => (p === 'appData' ? '/home/u/.config' : pinned ?? join('/home/u/.config', name)),
      setPath: (_p, path) => { calls.push(`setPath:${path}`); pinned = path },
      setAppUserModelId: (id) => { calls.push(`aumid:${id}`) },
    }
    const decision = applyAppIdentity(app, { env: {}, platform: 'linux', lstat: () => null })
    expect(decision.source).toBe('default')
    expect(app.getPath('userData')).toBe(join('/home/u/.config', '@craft-agent/electron'))
    expect(calls).toEqual(['setName:Muskeg Hub', `setPath:${join('/home/u/.config', '@craft-agent/electron')}`])
  })

  it('sets the AppUserModelID only for packaged Windows builds', () => {
    const { app, calls } = fakeApp({ appData: '/a', userData: '/a/dev' }, false)
    applyAppIdentity(app, { env: {}, platform: 'win32', lstat: () => null })
    expect(calls).toEqual(['setName:Muskeg Hub'])
  })
})

describe('deep-link scheme registration', () => {
  it('registers muskeghub first, then the legacy craftagents', () => {
    expect(getDeepLinkSchemesToRegister(undefined)).toEqual(['muskeghub', 'craftagents'])
    expect(getDeepLinkSchemesToRegister('  ')).toEqual(['muskeghub', 'craftagents'])
  })

  it('registers only the configured dev scheme when CRAFT_DEEPLINK_SCHEME is set', () => {
    expect(getDeepLinkSchemesToRegister('CraftAgents1')).toEqual(['craftagents1'])
  })

  it('claims the legacy scheme only when unowned or already ours', () => {
    expect(shouldClaimLegacyScheme({ isDefaultClient: false, currentOwnerName: '' })).toBe(true)
    expect(shouldClaimLegacyScheme({ isDefaultClient: true, currentOwnerName: 'Muskeg Hub' })).toBe(true)
    expect(shouldClaimLegacyScheme({ isDefaultClient: false, currentOwnerName: 'Craft Agents' })).toBe(false)
  })

  it('second-instance finds a deep link under either scheme or the override', () => {
    const schemes = getAppDeepLinkSchemes('craftagents2')
    expect(findDeepLinkArg(['/app', '--flag', 'muskeghub://settings'], schemes)).toBe('muskeghub://settings')
    expect(findDeepLinkArg(['/app', 'craftagents://allSessions'], schemes)).toBe('craftagents://allSessions')
    expect(findDeepLinkArg(['/app', 'CraftAgents2://settings'], schemes)).toBe('CraftAgents2://settings')
    expect(findDeepLinkArg(['/app', 'https://example.com', 'other://x'], schemes)).toBeUndefined()
  })
})
