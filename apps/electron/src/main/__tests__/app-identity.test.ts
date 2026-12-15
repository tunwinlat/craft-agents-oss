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
  releaseOwnedLegacySchemes,
  type IdentityApp,
  type ProtocolClientApp,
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

  it('sets the AppUserModelID only for packaged Windows builds', () => {
    const { app, calls } = fakeApp({ appData: '/a', userData: '/a/dev' }, false)
    applyAppIdentity(app, { env: {}, platform: 'win32', lstat: () => null })
    expect(calls).toEqual(['setName:Muskeg Hub'])
  })
})

describe('deep-link scheme registration', () => {
  it('registers only muskeghub, never the legacy craftagents', () => {
    expect(getDeepLinkSchemesToRegister(undefined)).toEqual(['muskeghub'])
    expect(getDeepLinkSchemesToRegister('  ')).toEqual(['muskeghub'])
    expect(getDeepLinkSchemesToRegister(undefined)).not.toContain('craftagents')
  })

  it('registers only the configured dev scheme when CRAFT_DEEPLINK_SCHEME is set', () => {
    expect(getDeepLinkSchemesToRegister('MuskegHub1')).toEqual(['muskeghub1'])
  })

  it('registers nothing for an invalid or reserved CRAFT_DEEPLINK_SCHEME', () => {
    for (const bad of ['https', 'http', 'file', 'javascript', 'craftagents', 'x', 'bad scheme']) {
      expect(getDeepLinkSchemesToRegister(bad)).toEqual([])
    }
  })

  it('second-instance finds a deep link under either scheme or the override', () => {
    const schemes = getAppDeepLinkSchemes('craftagents2')
    expect(findDeepLinkArg(['/app', '--flag', 'muskeghub://settings'], schemes)).toBe('muskeghub://settings')
    expect(findDeepLinkArg(['/app', 'craftagents://allSessions'], schemes)).toBe('craftagents://allSessions')
    expect(findDeepLinkArg(['/app', 'CraftAgents2://settings'], schemes)).toBe('CraftAgents2://settings')
    expect(findDeepLinkArg(['/app', 'https://example.com', 'other://x'], schemes)).toBeUndefined()
  })
})

/** Fake protocol-client API: `owned` is what isDefaultProtocolClient reports for each scheme. */
function fakeProtocolApp(owned: Record<string, boolean>, removeResult: boolean | 'throw' = true) {
  const calls: string[] = []
  const app: ProtocolClientApp = {
    isDefaultProtocolClient(protocol, path, args) {
      calls.push(`is:${protocol}${path ? `:${path}:${args?.join(',')}` : ''}`)
      return owned[protocol] ?? false
    },
    removeAsDefaultProtocolClient(protocol, path, args) {
      calls.push(`remove:${protocol}${path ? `:${path}:${args?.join(',')}` : ''}`)
      if (removeResult === 'throw') throw new Error('registry access denied')
      return removeResult
    },
  }
  return { app, calls }
}

describe('releaseOwnedLegacySchemes', () => {
  it('releases craftagents when a 1.0.x install left us as its default handler (macOS, Windows)', () => {
    for (const platform of ['darwin', 'win32'] as const) {
      const { app, calls } = fakeProtocolApp({ craftagents: true })
      expect(releaseOwnedLegacySchemes(app, { platform })).toEqual([{ scheme: 'craftagents', outcome: 'released' }])
      expect(calls).toEqual(['is:craftagents', 'remove:craftagents'])
    }
  })

  it('leaves an upstream Craft Agents registration alone', () => {
    for (const platform of ['darwin', 'win32', 'linux'] as const) {
      const { app, calls } = fakeProtocolApp({ craftagents: false })
      expect(releaseOwnedLegacySchemes(app, { platform })).toEqual([{ scheme: 'craftagents', outcome: 'not-owned' }])
      expect(calls).toEqual(['is:craftagents'])
    }
  })

  it('never touches the primary scheme', () => {
    const { app, calls } = fakeProtocolApp({ craftagents: true, muskeghub: true })
    releaseOwnedLegacySchemes(app, { platform: 'darwin' })
    expect(calls.some((c) => c.includes('muskeghub'))).toBe(false)
  })

  it('reports unsupported on Linux instead of calling the missing Electron API', () => {
    const { app, calls } = fakeProtocolApp({ craftagents: true })
    expect(releaseOwnedLegacySchemes(app, { platform: 'linux' })).toEqual([{ scheme: 'craftagents', outcome: 'unsupported' }])
    expect(calls).toEqual(['is:craftagents'])
  })

  it('reports a failed or throwing release without crashing startup', () => {
    expect(releaseOwnedLegacySchemes(fakeProtocolApp({ craftagents: true }, false).app, { platform: 'win32' })).toEqual([
      { scheme: 'craftagents', outcome: 'release-failed' },
    ])
    expect(releaseOwnedLegacySchemes(fakeProtocolApp({ craftagents: true }, 'throw').app, { platform: 'win32' })).toEqual([
      { scheme: 'craftagents', outcome: 'release-failed' },
    ])
    const throwingCheck: ProtocolClientApp = {
      isDefaultProtocolClient: () => {
        throw new Error('xdg-settings missing')
      },
      removeAsDefaultProtocolClient: () => true,
    }
    expect(releaseOwnedLegacySchemes(throwingCheck, { platform: 'linux' })).toEqual([{ scheme: 'craftagents', outcome: 'not-owned' }])
  })

  it('checks and releases the dev registration with the dev executable and script', () => {
    const { app, calls } = fakeProtocolApp({ craftagents: true })
    releaseOwnedLegacySchemes(app, { platform: 'win32', devArgs: ['/path/to/electron', ['/path/to/main.cjs']] })
    expect(calls).toEqual([
      'is:craftagents:/path/to/electron:/path/to/main.cjs',
      'remove:craftagents:/path/to/electron:/path/to/main.cjs',
    ])
  })
})
