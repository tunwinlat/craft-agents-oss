import { describe, it, expect } from 'bun:test'
import en from '@craft-agent/shared/i18n/locales/en.json'
import type { UpdateInfo } from '../../../shared/types'
import {
  clampPercent,
  getAutoCheckToggleView,
  getUpdateStatus,
  getUpdateStatusView,
  isConfirmedUpToDate,
  MAX_ERROR_LENGTH,
  type UpdateStatus,
} from '../update-status'

const base: UpdateInfo = {
  available: false,
  currentVersion: '1.0.1',
  latestVersion: null,
  downloadState: 'idle',
  downloadProgress: 0,
}

const info = (overrides: Partial<UpdateInfo>): UpdateInfo => ({ ...base, ...overrides })
const formatRelativeTime = (ms: number) => `at ${ms}`
const view = (status: UpdateStatus) => getUpdateStatusView(status, { formatRelativeTime })

describe('getUpdateStatus', () => {
  it('is loading before the first UpdateInfo arrives (Electron)', () => {
    expect(getUpdateStatus(null)).toEqual({ kind: 'loading' })
  })

  it('is unsupported/web before the first UpdateInfo arrives in the web UI', () => {
    expect(getUpdateStatus(null, { isWeb: true })).toEqual({ kind: 'unsupported', reason: 'web' })
  })

  it('treats an absent updatesSupported as supported (back-compat)', () => {
    expect(getUpdateStatus(info({ lastCheckedAt: 5 })).kind).toBe('upToDate')
  })

  it('treats an absent updatesSupported as unsupported/web in the web UI', () => {
    expect(getUpdateStatus(info({}), { isWeb: true })).toEqual({ kind: 'unsupported', reason: 'web' })
  })

  it.each(['dev', 'platform', 'not-appimage', 'no-feed', 'disabled', 'web'] as const)(
    'passes through unsupported reason %s',
    (reason) => {
      expect(getUpdateStatus(info({ updatesSupported: false, unsupportedReason: reason })))
        .toEqual({ kind: 'unsupported', reason })
    },
  )

  it('maps a missing or unknown unsupported reason to unknown', () => {
    expect(getUpdateStatus(info({ updatesSupported: false }))).toEqual({ kind: 'unsupported', reason: 'unknown' })
    expect(getUpdateStatus(info({ updatesSupported: false, unsupportedReason: 'bogus' as never })))
      .toEqual({ kind: 'unsupported', reason: 'unknown' })
  })

  it('unsupported wins over any download state', () => {
    expect(getUpdateStatus(info({ updatesSupported: false, unsupportedReason: 'dev', downloadState: 'ready' })).kind)
      .toBe('unsupported')
  })

  it('maps checking from the main process or an in-flight manual check', () => {
    expect(getUpdateStatus(info({ updatesSupported: true, checking: true }))).toEqual({ kind: 'checking' })
    expect(getUpdateStatus(info({ updatesSupported: true }), { checkInFlight: true })).toEqual({ kind: 'checking' })
  })

  it('maps up to date with the last-checked time', () => {
    expect(getUpdateStatus(info({ updatesSupported: true, lastCheckedAt: 1234 })))
      .toEqual({ kind: 'upToDate', lastCheckedAt: 1234 })
  })

  it('maps never-checked to notChecked', () => {
    expect(getUpdateStatus(info({ updatesSupported: true }))).toEqual({ kind: 'notChecked' })
  })

  it('maps an available, not-yet-downloading update', () => {
    expect(getUpdateStatus(info({ available: true, latestVersion: '1.0.2', lastCheckedAt: 1 })))
      .toEqual({ kind: 'available', version: '1.0.2' })
  })

  it('maps downloading with clamped, rounded progress', () => {
    expect(getUpdateStatus(info({ available: true, latestVersion: '1.0.2', downloadState: 'downloading', downloadProgress: 42.6 })))
      .toEqual({ kind: 'downloading', version: '1.0.2', percent: 43 })
    expect(getUpdateStatus(info({ available: true, latestVersion: '1.0.2', downloadState: 'downloading', downloadProgress: 250 })))
      .toEqual({ kind: 'downloading', version: '1.0.2', percent: 100 })
  })

  it('maps ready and installing', () => {
    expect(getUpdateStatus(info({ available: true, latestVersion: '1.0.2', downloadState: 'ready' })))
      .toEqual({ kind: 'ready', version: '1.0.2' })
    expect(getUpdateStatus(info({ available: true, latestVersion: '1.0.2', downloadState: 'installing' })))
      .toEqual({ kind: 'installing', version: '1.0.2' })
  })

  it('keeps ready/downloading visible while a background check runs', () => {
    expect(getUpdateStatus(info({ available: true, latestVersion: '1.0.2', downloadState: 'ready', checking: true })).kind)
      .toBe('ready')
    expect(getUpdateStatus(info({ available: true, latestVersion: '1.0.2', downloadState: 'downloading' }), { checkInFlight: true }).kind)
      .toBe('downloading')
  })

  it('maps error with a normalized, length-capped message', () => {
    expect(getUpdateStatus(info({ downloadState: 'error', error: '  net::ERR_INTERNET_DISCONNECTED\n ' })))
      .toEqual({ kind: 'error', message: 'net::ERR_INTERNET_DISCONNECTED' })
    const long = getUpdateStatus(info({ downloadState: 'error', error: 'x'.repeat(500) }))
    expect(long.kind === 'error' && long.message?.length).toBe(MAX_ERROR_LENGTH)
    expect(getUpdateStatus(info({ downloadState: 'error' }))).toEqual({ kind: 'error', message: null })
  })

  it('a retry (checking) supersedes a previous error', () => {
    expect(getUpdateStatus(info({ downloadState: 'error', error: 'x', checking: true })).kind).toBe('checking')
    expect(getUpdateStatus(info({ downloadState: 'error', error: 'x' }), { checkInFlight: true }).kind).toBe('checking')
  })
})

describe('getUpdateStatusView (state → UI)', () => {
  const cases: Array<[string, UpdateStatus, Partial<ReturnType<typeof view>>]> = [
    ['loading', { kind: 'loading' }, { messageKey: 'common.loading', action: null, busy: false }],
    ['checking', { kind: 'checking' }, { messageKey: 'settings.about.status.checking', action: 'check', busy: true }],
    ['upToDate', { kind: 'upToDate', lastCheckedAt: 7 },
      { messageKey: 'settings.about.status.upToDateCheckedAt', messageParams: { time: 'at 7' }, action: 'check', busy: false }],
    ['notChecked', { kind: 'notChecked' }, { messageKey: 'settings.about.status.notChecked', action: 'check' }],
    ['available', { kind: 'available', version: '1.0.2' },
      { messageKey: 'settings.about.status.available', messageParams: { version: '1.0.2' }, action: 'check' }],
    ['downloading', { kind: 'downloading', version: '1.0.2', percent: 42 },
      { messageKey: 'settings.about.status.downloading', progress: 42, action: null }],
    ['ready', { kind: 'ready', version: '1.0.2' },
      { messageKey: 'settings.about.status.ready', messageParams: { version: '1.0.2' }, action: 'install', progress: null }],
    ['installing', { kind: 'installing', version: '1.0.2' },
      { messageKey: 'settings.about.status.installing', action: null, busy: true }],
    ['error', { kind: 'error', message: 'offline' },
      { messageKey: 'settings.about.status.error', messageParams: { message: 'offline' }, action: 'retry', tone: 'error' }],
    ['error (no message)', { kind: 'error', message: null },
      { messageKey: 'settings.about.status.errorGeneric', action: 'retry', tone: 'error' }],
    ['unsupported dev', { kind: 'unsupported', reason: 'dev' },
      { messageKey: 'settings.about.unsupported.dev', action: null, showReleasesLink: false, tone: 'neutral' }],
    ['unsupported not-appimage', { kind: 'unsupported', reason: 'not-appimage' },
      { messageKey: 'settings.about.unsupported.notAppImage', action: null, showReleasesLink: true }],
    ['unsupported platform', { kind: 'unsupported', reason: 'platform' },
      { messageKey: 'settings.about.unsupported.platform', action: null, showReleasesLink: true }],
    ['unsupported no-feed', { kind: 'unsupported', reason: 'no-feed' },
      { messageKey: 'settings.about.unsupported.generic', action: null }],
    ['unsupported disabled', { kind: 'unsupported', reason: 'disabled' },
      { messageKey: 'settings.about.unsupported.disabled', action: null }],
    ['unsupported web', { kind: 'unsupported', reason: 'web' },
      { messageKey: 'settings.about.unsupported.web', action: null, showReleasesLink: false }],
    ['unsupported unknown', { kind: 'unsupported', reason: 'unknown' },
      { messageKey: 'settings.about.unsupported.generic', action: null }],
  ]

  it.each(cases)('%s', (_name, status, expected) => {
    expect(view(status)).toMatchObject(expected)
  })

  it('never shows an action for unsupported builds', () => {
    for (const [, status] of cases) {
      if (status.kind === 'unsupported') expect(view(status).action).toBeNull()
    }
  })

  it('every message key exists in en.json (keys are dynamic, so the coverage script cannot see them)', () => {
    const keys = en as Record<string, string>
    for (const [, status] of cases) {
      const key = view(status).messageKey
      expect(keys[key], key).toBeString()
    }
    // Keys used directly by AboutUpdatesRow alongside the view.
    for (const key of ['settings.about.status.upToDate', 'settings.about.updates', 'settings.about.downloadProgress', 'settings.about.viewReleases']) {
      expect(keys[key], key).toBeString()
    }
  })
})

describe('isConfirmedUpToDate (manual-check toast)', () => {
  it('is true only for a finished, supported, no-update result', () => {
    expect(isConfirmedUpToDate(info({ updatesSupported: true, lastCheckedAt: 1 }))).toBe(true)
    expect(isConfirmedUpToDate(info({}))).toBe(true)
    expect(isConfirmedUpToDate(info({ updatesSupported: false, unsupportedReason: 'dev' }))).toBe(false)
    expect(isConfirmedUpToDate(info({ checking: true }))).toBe(false)
    expect(isConfirmedUpToDate(info({ available: true, latestVersion: '1.0.2' }))).toBe(false)
    expect(isConfirmedUpToDate(info({ downloadState: 'error', error: 'offline' }))).toBe(false)
  })
})

describe('clampPercent', () => {
  it('handles junk input', () => {
    expect(clampPercent(Number.NaN)).toBe(0)
    expect(clampPercent(undefined)).toBe(0)
    expect(clampPercent(-5)).toBe(0)
    expect(clampPercent(99.5)).toBe(100)
  })
})

describe('getAutoCheckToggleView (Settings → About → Check for updates automatically)', () => {
  it('is on and enabled by default (preference never set)', () => {
    expect(getAutoCheckToggleView(info({ updatesSupported: true }))).toEqual({
      visible: true, checked: true, disabled: false, lockedByEnv: false,
    })
    // Older main processes don't send updatesSupported or autoCheckEnabled.
    expect(getAutoCheckToggleView(base)).toMatchObject({ visible: true, checked: true, disabled: false })
  })

  it('reflects the preference when turned off', () => {
    expect(getAutoCheckToggleView(info({ updatesSupported: true, autoCheckEnabled: false }))).toEqual({
      visible: true, checked: false, disabled: false, lockedByEnv: false,
    })
  })

  it('env kill switch wins: shown off and disabled even with the preference on, naming the env var', () => {
    const killed = info({ updatesSupported: false, unsupportedReason: 'disabled', autoCheckEnabled: true, disabledByEnv: 'CRAFT_DISABLE_UPDATES' })
    expect(getAutoCheckToggleView(killed)).toEqual({
      visible: true, checked: false, disabled: true, lockedByEnv: true, envName: 'CRAFT_DISABLE_UPDATES',
    })
    // An older main process doesn't send the name: fall back to the documented one.
    const unnamed = info({ updatesSupported: false, unsupportedReason: 'disabled' })
    expect(getAutoCheckToggleView(unnamed).envName).toBe('MUSKEG_DISABLE_UPDATES')
  })

  it('env kill switch hides Check Now; the switch being off does not', () => {
    const killed = info({ updatesSupported: false, unsupportedReason: 'disabled', autoCheckEnabled: true })
    expect(view(getUpdateStatus(killed)).action).toBeNull()
    expect(view(getUpdateStatus(killed)).messageKey).toBe('settings.about.unsupported.disabled')
    const off = info({ updatesSupported: true, autoCheckEnabled: false })
    expect(view(getUpdateStatus(off)).action).toBe('check')
  })

  it('is hidden while loading and on builds that never check', () => {
    expect(getAutoCheckToggleView(null).visible).toBe(false)
    for (const reason of ['dev', 'platform', 'not-appimage', 'no-feed', 'web'] as const) {
      expect(getAutoCheckToggleView(info({ updatesSupported: false, unsupportedReason: reason })).visible).toBe(false)
    }
    expect(getAutoCheckToggleView(info({ updatesSupported: true }), { isWeb: true }).visible).toBe(false)
  })

  it('has its copy in en.json', () => {
    const messages = en as Record<string, string>
    expect(messages['settings.about.autoCheck']).toBe('Check for updates automatically')
    expect(messages['settings.about.autoCheckDesc']).toBeTruthy()
    expect(messages['settings.about.autoCheckEnvNote']).toBe('Turned off for this install by {{name}}. Remove it to use this switch.')
  })
})
