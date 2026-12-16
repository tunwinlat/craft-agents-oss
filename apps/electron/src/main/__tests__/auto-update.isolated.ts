import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { EventEmitter } from 'events'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'

// Isolated: replaces electron, electron-updater, the logger and config for this file only.

// ─── Fakes ────────────────────────────────────────────────────────────────────

let appVersion = '1.0.1'
let dismissedVersion: string | null = null
/** Stored `autoUpdateChecks` (undefined = never set, which means on). */
let storedAutoCheck: boolean | undefined = undefined
let autoCheckReadFails = false
let autoCheckWriteFails = false

/** Behaviour of the next autoUpdater.checkForUpdates() call. */
type Scenario =
  | { kind: 'available'; version: string }
  | { kind: 'not-available'; version: string }
  | { kind: 'error'; error: Error }
let scenario: Scenario = { kind: 'not-available', version: '1.0.1' }
let checkGate: Promise<void> | null = null

class FakeUpdater extends EventEmitter {
  autoDownload = true
  autoInstallOnAppQuit = false
  allowPrerelease = false
  allowDowngrade = true
  logger: unknown = null
  checkForUpdates = mock(async () => {
    if (checkGate) await checkGate
    this.emit('checking-for-update')
    const s = scenario
    if (s.kind === 'error') {
      // electron-updater emits 'error' AND rejects for check failures.
      this.emit('error', s.error)
      throw s.error
    }
    if (s.kind === 'available') {
      this.emit('update-available', { version: s.version })
    } else {
      this.emit('update-not-available', { version: s.version })
    }
    return { updateInfo: { version: s.version } }
  })
  downloadUpdate = mock(async () => {
    this.emit('download-progress', { percent: 41.6 })
    this.emit('download-progress', { percent: 41.9 }) // same integer percent: not re-broadcast
    this.emit('download-progress', { percent: 100 })
    this.emit('update-downloaded', { version: (scenario as { version: string }).version })
    return ['/tmp/x']
  })
  quitAndInstall = mock(() => {})
}

// One instance for the whole file (bun snapshots mocked module exports); reset in beforeEach.
const fake = new FakeUpdater()
const onSpy = mock(() => {})
const originalOn = fake.on.bind(fake)
fake.on = ((...args: Parameters<typeof originalOn>) => {
  onSpy()
  return originalOn(...args)
}) as typeof fake.on

mock.module('electron', () => ({
  app: {
    isPackaged: true,
    getName: () => 'Muskeg Hub',
    getPath: () => '/tmp',
    getVersion: () => appVersion,
  },
  BrowserWindow: { getAllWindows: () => [] },
}))
mock.module('electron-updater', () => ({
  get autoUpdater() {
    return fake
  },
}))
const noopLog = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }
mock.module('../logger', () => ({ mainLog: noopLog, autoUpdateLog: noopLog }))
mock.module('../menu', () => ({ rebuildMenu: async () => {} }))
mock.module('@craft-agent/shared/version', () => ({ getAppVersion: () => appVersion }))
mock.module('@craft-agent/shared/config', () => ({
  getDismissedUpdateVersion: () => dismissedVersion,
  clearDismissedUpdateVersion: () => {
    dismissedVersion = null
  },
  getAutoUpdateChecksEnabled: () => {
    if (autoCheckReadFails) throw new Error('config.json unreadable')
    return storedAutoCheck !== false
  },
  setAutoUpdateChecksEnabled: (enabled: boolean) => {
    if (autoCheckWriteFails) throw new Error('No app configuration to save this setting to yet')
    storedAutoCheck = enabled
  },
}))

const au = await import('../auto-update')
type Support = ReturnType<typeof au.evaluateUpdateSupport>

const SUPPORTED: Support = { supported: true, feedPath: '/opt/app/resources/app-update.yml' }

let events: Array<{ channel: string; payload: any }> = []
const sink = (channel: string, _target: unknown, payload: unknown) => {
  events.push({ channel, payload })
}
const states = () => events.filter(e => e.channel === RPC_CHANNELS.update.AVAILABLE).map(e => e.payload)
const progress = () => events.filter(e => e.channel === RPC_CHANNELS.update.DOWNLOAD_PROGRESS).map(e => e.payload)

beforeEach(() => {
  fake.removeAllListeners()
  fake.checkForUpdates.mockClear()
  fake.downloadUpdate.mockClear()
  fake.quitAndInstall.mockClear()
  Object.assign(fake, { autoDownload: true, autoInstallOnAppQuit: false, allowPrerelease: false, allowDowngrade: true })
  onSpy.mockClear()
  appVersion = '1.0.1'
  dismissedVersion = null
  storedAutoCheck = undefined
  autoCheckReadFails = false
  autoCheckWriteFails = false
  scenario = { kind: 'not-available', version: '1.0.1' }
  checkGate = null
  events = []
  au.setAutoUpdateEventSink(sink as never)
})

afterEach(() => {
  au.__resetForTests()
})

// ─── Gate (pure) ──────────────────────────────────────────────────────────────

describe('evaluateUpdateSupport', () => {
  const FEED = '/opt/app/resources/app-update.yml'
  const APPIMAGE = '/home/u/Apps/Muskeg-Hub-x64.AppImage'
  const base = {
    isPackaged: true,
    platform: 'win32' as NodeJS.Platform,
    env: {} as Record<string, string | undefined>,
    resourcesPath: '/opt/app/resources',
    execPath: 'C:\\Users\\u\\AppData\\Local\\Programs\\Muskeg Hub\\Muskeg Hub.exe',
    fileExists: (p: string) => p === FEED,
    isRegularFile: (p: string) => p === APPIMAGE,
  }
  const linuxAppImage = {
    ...base,
    platform: 'linux' as NodeJS.Platform,
    env: { APPIMAGE, APPDIR: '/tmp/.mount_MuskegAbc' },
    execPath: '/tmp/.mount_MuskegAbc/muskeg-hub',
  }

  it('dev / unpacked build is unsupported', () => {
    expect(au.evaluateUpdateSupport({ ...base, isPackaged: false })).toMatchObject({ supported: false, reason: 'dev' })
  })

  it('packaged win32 with a feed is supported', () => {
    expect(au.evaluateUpdateSupport(base)).toEqual({ supported: true, feedPath: FEED })
  })

  it('darwin is unsupported even when packaged with a feed', () => {
    expect(au.evaluateUpdateSupport({ ...base, platform: 'darwin' })).toMatchObject({ supported: false, reason: 'platform' })
  })

  it('linux running from a mounted AppImage is supported', () => {
    expect(au.evaluateUpdateSupport(linuxAppImage)).toEqual({ supported: true, feedPath: FEED })
  })

  it('linux without APPIMAGE (deb/rpm/tar) is not-appimage', () => {
    expect(au.evaluateUpdateSupport({ ...linuxAppImage, env: { APPDIR: '/tmp/.mount_MuskegAbc' } }))
      .toMatchObject({ supported: false, reason: 'not-appimage' })
  })

  it('linux without APPDIR is not-appimage', () => {
    expect(au.evaluateUpdateSupport({ ...linuxAppImage, env: { APPIMAGE } }))
      .toMatchObject({ supported: false, reason: 'not-appimage' })
  })

  it('linux whose executable is outside APPDIR (inherited env) is not-appimage', () => {
    expect(au.evaluateUpdateSupport({ ...linuxAppImage, execPath: '/opt/Muskeg Hub/muskeg-hub' }))
      .toMatchObject({ supported: false, reason: 'not-appimage' })
    expect(au.evaluateUpdateSupport({ ...linuxAppImage, execPath: '/tmp/.mount_MuskegAbcd/muskeg-hub' }))
      .toMatchObject({ supported: false, reason: 'not-appimage' })
  })

  it('linux with APPIMAGE not ending in .AppImage or not a regular file is not-appimage', () => {
    expect(au.evaluateUpdateSupport({ ...linuxAppImage, env: { ...linuxAppImage.env, APPIMAGE: '/home/u/.bashrc' }, isRegularFile: () => true }))
      .toMatchObject({ supported: false, reason: 'not-appimage' })
    expect(au.evaluateUpdateSupport({ ...linuxAppImage, isRegularFile: () => false }))
      .toMatchObject({ supported: false, reason: 'not-appimage' })
  })

  it('missing app-update.yml is no-feed', () => {
    expect(au.evaluateUpdateSupport({ ...base, fileExists: () => false })).toMatchObject({ supported: false, reason: 'no-feed' })
    expect(au.evaluateUpdateSupport({ ...linuxAppImage, fileExists: () => false })).toMatchObject({ supported: false, reason: 'no-feed' })
    expect(au.evaluateUpdateSupport({ ...base, resourcesPath: undefined })).toMatchObject({ supported: false, reason: 'no-feed' })
  })

  for (const name of ['MUSKEG_DISABLE_UPDATES', 'CRAFT_DISABLE_UPDATES']) {
    it(`kill switch ${name} disables updates (1/true/yes, case-insensitive)`, () => {
      for (const value of ['1', 'true', 'YES', ' True ']) {
        expect(au.evaluateUpdateSupport({ ...base, env: { [name]: value } })).toMatchObject({ supported: false, reason: 'disabled' })
      }
      for (const value of ['0', 'false', '', 'no']) {
        expect(au.evaluateUpdateSupport({ ...base, env: { [name]: value } }).supported).toBe(true)
      }
    })
  }
})

describe('isPrereleaseVersion', () => {
  it('detects semver prerelease suffixes only', () => {
    expect(au.isPrereleaseVersion('1.1.0-beta.1')).toBe(true)
    expect(au.isPrereleaseVersion('1.0.1')).toBe(false)
    expect(au.isPrereleaseVersion('1.0.1+build.5')).toBe(false)
  })
})

// ─── Unsupported paths: no network ────────────────────────────────────────────

describe('unsupported builds never touch electron-updater', () => {
  const reasons = ['dev', 'platform', 'not-appimage', 'no-feed', 'disabled'] as const

  for (const reason of reasons) {
    it(`${reason}: check, launch check, scheduler and install are no-ops`, async () => {
      au.__resetForTests({ supported: false, reason, detail: 'test' })

      const info = await au.checkForUpdates({ autoDownload: true })
      expect(info).toMatchObject({
        available: false,
        latestVersion: null,
        downloadState: 'idle',
        updatesSupported: false,
        unsupportedReason: reason,
        checking: false,
      })
      expect(info.error).toBeUndefined()
      expect(await au.checkForUpdatesOnLaunch()).toEqual({ action: 'unsupported', reason })

      const stop = au.scheduleUpdateChecks({ launchDelayMs: 1, intervalMs: 1 })
      await new Promise(r => setTimeout(r, 20))
      stop()

      await expect(au.installUpdate()).rejects.toThrow('No update ready to install')
      expect(au.getUpdateInfo()).toMatchObject({ updatesSupported: false, unsupportedReason: reason })

      expect(fake.checkForUpdates).not.toHaveBeenCalled()
      expect(fake.downloadUpdate).not.toHaveBeenCalled()
      expect(onSpy).not.toHaveBeenCalled() // updater was never even configured
      expect(events).toEqual([])
    })
  }

  it('the real gate in this test process (unpacked bun, not an AppImage) is unsupported', async () => {
    au.__resetForTests()
    const support = au.getUpdateSupport()
    expect(support.supported).toBe(false)
    await au.checkForUpdates()
    expect(fake.checkForUpdates).not.toHaveBeenCalled()
  })
})

// ─── Supported flow ───────────────────────────────────────────────────────────

describe('supported build', () => {
  beforeEach(() => {
    au.__resetForTests(SUPPORTED)
  })

  it('configures the updater: no auto download, install on quit, no downgrade, stable channel', async () => {
    await au.checkForUpdates()
    expect(fake.autoDownload).toBe(false)
    expect(fake.autoInstallOnAppQuit).toBe(true)
    expect(fake.allowDowngrade).toBe(false)
    expect(fake.allowPrerelease).toBe(false)
  })

  it('allowPrerelease is true only when the running version is a prerelease', async () => {
    appVersion = '1.1.0-beta.2'
    await au.checkForUpdates()
    expect(fake.allowPrerelease).toBe(true)
  })

  it('no update: broadcasts check start then up-to-date with lastCheckedAt', async () => {
    const before = Date.now()
    const info = await au.checkForUpdates()
    expect(info).toMatchObject({ available: false, downloadState: 'idle', checking: false, updatesSupported: true })
    expect(info.lastCheckedAt).toBeGreaterThanOrEqual(before)
    const s = states()
    expect(s[0]).toMatchObject({ checking: true, updatesSupported: true })
    expect(s.at(-1)).toMatchObject({ checking: false, available: false, latestVersion: '1.0.1' })
  })

  it('update found: downloads in the background, reports progress, then ready', async () => {
    scenario = { kind: 'available', version: '1.0.2' }
    const info = await au.checkForUpdates()
    await new Promise(r => setTimeout(r, 0))
    expect(fake.downloadUpdate).toHaveBeenCalledTimes(1)
    expect(info.latestVersion).toBe('1.0.2')
    const s = states()
    expect(s.map(x => x.downloadState)).toEqual(['idle', 'downloading', 'ready'])
    expect(s[0].checking).toBe(true)
    expect(s[1]).toMatchObject({ available: true, checking: false, downloadProgress: 0 })
    expect(s[2]).toMatchObject({ available: true, downloadProgress: 100 })
    expect(progress()).toEqual([42, 100])
    expect(au.getUpdateInfo().downloadState).toBe('ready')
    // A ready update makes later checks skip the network.
    await au.checkForUpdates()
    expect(fake.checkForUpdates).toHaveBeenCalledTimes(1)
  })

  it('a periodic/launch check does not download a dismissed version; a manual check does', async () => {
    scenario = { kind: 'available', version: '1.0.2' }
    dismissedVersion = '1.0.2'
    expect(await au.checkForUpdatesOnLaunch()).toEqual({ action: 'skipped', reason: 'dismissed', version: '1.0.2' })
    expect(fake.downloadUpdate).not.toHaveBeenCalled()
    expect(au.getUpdateInfo()).toMatchObject({ available: true, downloadState: 'idle' })

    await au.checkForUpdates({ trigger: 'manual' })
    await new Promise(r => setTimeout(r, 0))
    expect(fake.downloadUpdate).toHaveBeenCalledTimes(1)
  })

  it('a manual check joining a periodic check still downloads a dismissed version', async () => {
    scenario = { kind: 'available', version: '1.0.2' }
    dismissedVersion = '1.0.2'
    let release!: () => void
    checkGate = new Promise<void>(r => (release = r))
    const periodic = au.checkForUpdates({ trigger: 'periodic' })
    const manual = au.checkForUpdates()
    release()
    await periodic
    const info = await manual
    await new Promise(r => setTimeout(r, 0))
    expect(fake.checkForUpdates).toHaveBeenCalledTimes(1)
    expect(fake.downloadUpdate).toHaveBeenCalledTimes(1)
    expect(['downloading', 'ready']).toContain(info.downloadState)
    expect(au.getUpdateInfo().downloadState).toBe('ready')
  })

  it('a manual check after a skipped dismissed version re-checks and downloads', async () => {
    scenario = { kind: 'available', version: '1.0.2' }
    dismissedVersion = '1.0.2'
    await au.checkForUpdates({ trigger: 'periodic' })
    expect(fake.downloadUpdate).not.toHaveBeenCalled()
    await au.checkForUpdates()
    await new Promise(r => setTimeout(r, 0))
    expect(fake.downloadUpdate).toHaveBeenCalledTimes(1)
  })

  it('getUpdateInfo reports support before any check has run', () => {
    expect(au.getUpdateInfo()).toMatchObject({ updatesSupported: true, downloadState: 'idle', available: false })
    au.__resetForTests({ supported: false, reason: 'platform', detail: 'test' })
    expect(au.getUpdateInfo()).toMatchObject({ updatesSupported: false, unsupportedReason: 'platform' })
    expect(fake.checkForUpdates).not.toHaveBeenCalled()
  })

  it('check resolves with the final state, not checking:true', async () => {
    const info = await au.checkForUpdates()
    expect(info.checking).toBe(false)
    expect(info.lastCheckedAt).toBeNumber()
  })

  it('concurrent checks are coalesced into one request', async () => {
    let release!: () => void
    checkGate = new Promise<void>(r => (release = r))
    const a = au.checkForUpdates()
    const b = au.checkForUpdates({ trigger: 'periodic' })
    const c = au.checkForUpdates({ trigger: 'launch' })
    const d = au.checkForUpdates() // manual join: wraps the same request
    expect(a).toBe(b)
    expect(b).toBe(c)
    release()
    await Promise.all([a, b, c, d])
    expect(fake.checkForUpdates).toHaveBeenCalledTimes(1)
    // After it settles a new check makes a new request.
    await au.checkForUpdates()
    expect(fake.checkForUpdates).toHaveBeenCalledTimes(2)
  })

  it('errors become a fixed user-safe message, reported once, and a later check retries', async () => {
    const leaky = Object.assign(
      new Error('Cannot parse releases feed: Error: x\n    at foo (/home/u/app.js:1:1),\nXML:\n<feed><link href="https://github.com/tunwinlat/muskeg-hub/releases?token=abc"/></feed>'),
      { code: 'ERR_UPDATER_INVALID_RELEASE_FEED' },
    )
    scenario = { kind: 'error', error: leaky }
    const info = await au.checkForUpdates()
    expect(info).toMatchObject({ downloadState: 'error', checking: false })
    expect(info.error).toBe("The update information couldn't be read. Try again later.")
    expect(info.lastCheckedAt).toBeNumber()
    expect(states().filter(s => s.downloadState === 'error')).toHaveLength(1)

    scenario = { kind: 'not-available', version: '1.0.1' }
    const retry = await au.checkForUpdates()
    expect(retry).toMatchObject({ downloadState: 'idle', checking: false })
    expect(retry.error).toBeUndefined()
    expect(fake.checkForUpdates).toHaveBeenCalledTimes(2)
  })

  it('scheduler runs the launch check after the delay and then periodically, and stops cleanly', async () => {
    const stop = au.scheduleUpdateChecks({ launchDelayMs: 5, intervalMs: 15 })
    expect(fake.checkForUpdates).not.toHaveBeenCalled()
    await new Promise(r => setTimeout(r, 60))
    const calls = fake.checkForUpdates.mock.calls.length
    expect(calls).toBeGreaterThanOrEqual(2)
    stop()
    await new Promise(r => setTimeout(r, 40))
    expect(fake.checkForUpdates.mock.calls.length).toBe(calls)
  })

  it('install calls quitAndInstall only when an update is ready', async () => {
    await expect(au.installUpdate()).rejects.toThrow('No update ready to install')
    scenario = { kind: 'available', version: '1.0.2' }
    await au.checkForUpdates()
    await new Promise(r => setTimeout(r, 0))
    await au.installUpdate()
    expect(fake.quitAndInstall).toHaveBeenCalledWith(false, true)
    expect(au.isUpdating()).toBe(true)
    expect(states().at(-1)).toMatchObject({ downloadState: 'installing' })
  })
})

// ─── Error mapping ────────────────────────────────────────────────────────────

describe('toUserSafeUpdateError', () => {
  const cases: Array<[unknown, string]> = [
    [{ code: 'ERR_UPDATER_LATEST_VERSION_NOT_FOUND', message: 'Unable to find latest version on GitHub (https://github.com/x/y/releases/latest)' }, 'No published update was found. Try again later.'],
    [{ code: 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND', message: 'Cannot find latest.yml' }, 'No published update was found. Try again later.'],
    [new Error('No published versions on GitHub'), 'No published update was found. Try again later.'],
    [{ code: 'ERR_CHECKSUM_MISMATCH', message: 'sha512 checksum mismatch, expected abc' }, 'The downloaded update failed verification and was discarded.'],
    [{ code: 'ERR_UPDATER_INVALID_SIGNATURE', message: 'not signed by the application owner: CN=x' }, 'The downloaded update failed verification and was discarded.'],
    [{ code: 'ENOTFOUND', message: 'getaddrinfo ENOTFOUND github.com' }, "Couldn't reach the update server. Check your connection and try again."],
    [{ code: 'ECONNRESET', message: 'socket hang up' }, "Couldn't reach the update server. Check your connection and try again."],
    [new Error('net::ERR_INTERNET_DISCONNECTED'), "Couldn't reach the update server. Check your connection and try again."],
    [{ code: 'HTTP_ERROR_503', statusCode: 503, message: '503 Service Unavailable\n"method: GET url: https://github.com/..."' }, 'The update server returned an error (HTTP 503). Try again later.'],
    [{ code: 'ERR_UPDATER_OLD_FILE_NOT_FOUND', message: 'APPIMAGE env is not defined' }, 'The running app file could not be found, so it cannot be updated in place.'],
    [{ code: 'ENOSPC', message: '/home/u/.cache/x: no space' }, 'Not enough disk space to download the update.'],
    [new Error('something odd at /home/u/secret/path https://example.com?token=1'), 'The update failed. Try again later.'],
    [undefined, 'The update failed. Try again later.'],
  ]
  for (const [input, expected] of cases) {
    it(`maps ${(input as { code?: string })?.code ?? (input as Error)?.message ?? 'undefined'}`, () => {
      const out = au.toUserSafeUpdateError(input)
      expect(out).toBe(expected)
      expect(out).not.toMatch(/https?:|\/home\/|token|<feed|\n/)
    })
  }
})

// ─── Automatic checks preference (Settings → About) ───────────────────────────

describe('automatic update checks preference', () => {
  const tick = (ms: number) => new Promise(r => setTimeout(r, ms))

  it('shouldRunAutomaticCheck: needs a supported build and the preference on', () => {
    expect(au.shouldRunAutomaticCheck(SUPPORTED, true)).toBe(true)
    expect(au.shouldRunAutomaticCheck(SUPPORTED, false)).toBe(false)
    const killed: Support = { supported: false, reason: 'disabled', detail: 'MUSKEG_DISABLE_UPDATES is set' }
    expect(au.shouldRunAutomaticCheck(killed, true)).toBe(false)
    expect(au.shouldRunAutomaticCheck(killed, false)).toBe(false)
  })

  it('default (never set): on, and the scheduler checks at launch and periodically', async () => {
    au.__resetForTests(SUPPORTED)
    expect(au.isAutoCheckEnabled()).toBe(true)
    expect(au.getUpdateInfo().autoCheckEnabled).toBe(true)
    const stop = au.scheduleUpdateChecks({ launchDelayMs: 5, intervalMs: 15 })
    await tick(60)
    stop()
    expect(fake.checkForUpdates.mock.calls.length).toBeGreaterThanOrEqual(2)
  })

  it('off: no launch check and no periodic check', async () => {
    storedAutoCheck = false
    au.__resetForTests(SUPPORTED)
    expect(au.getUpdateInfo()).toMatchObject({ updatesSupported: true, autoCheckEnabled: false })
    expect(await au.checkForUpdatesOnLaunch()).toEqual({ action: 'skipped', reason: 'auto-check-off' })
    const stop = au.scheduleUpdateChecks({ launchDelayMs: 5, intervalMs: 10 })
    await tick(60)
    stop()
    expect(fake.checkForUpdates).not.toHaveBeenCalled()
    expect(fake.downloadUpdate).not.toHaveBeenCalled()
  })

  it('off: a manual check (Check Now, app menu) still runs and downloads', async () => {
    storedAutoCheck = false
    au.__resetForTests(SUPPORTED)
    scenario = { kind: 'available', version: '1.0.2' }
    const info = await au.checkForUpdates({ autoDownload: true })
    await tick(0)
    expect(fake.checkForUpdates).toHaveBeenCalledTimes(1)
    expect(fake.downloadUpdate).toHaveBeenCalledTimes(1)
    expect(info.available).toBe(true)
  })

  it('evaluateUpdateSupport names the kill-switch env var that is set', () => {
    const base = {
      isPackaged: true, platform: 'win32' as const, resourcesPath: '/opt/app/resources', execPath: '/opt/app/app.exe',
      fileExists: () => true, isRegularFile: () => true,
    }
    expect(au.evaluateUpdateSupport({ ...base, env: { MUSKEG_DISABLE_UPDATES: '1' } })).toMatchObject({ reason: 'disabled', envName: 'MUSKEG_DISABLE_UPDATES' })
    expect(au.evaluateUpdateSupport({ ...base, env: { CRAFT_DISABLE_UPDATES: 'yes' } })).toMatchObject({ reason: 'disabled', envName: 'CRAFT_DISABLE_UPDATES' })
  })

  it('env kill switch wins over the preference: no check of any kind, not even manual', async () => {
    storedAutoCheck = true
    au.__resetForTests({ supported: false, reason: 'disabled', detail: 'MUSKEG_DISABLE_UPDATES is set', envName: 'MUSKEG_DISABLE_UPDATES' })
    expect(au.getUpdateInfo()).toMatchObject({
      updatesSupported: false, unsupportedReason: 'disabled', autoCheckEnabled: true, disabledByEnv: 'MUSKEG_DISABLE_UPDATES',
    })
    expect(await au.checkForUpdatesOnLaunch()).toEqual({ action: 'unsupported', reason: 'disabled' })
    const stop = au.scheduleUpdateChecks({ launchDelayMs: 1, intervalMs: 1 })
    await tick(20)
    stop()
    await au.checkForUpdates({ autoDownload: true })
    expect(fake.checkForUpdates).not.toHaveBeenCalled()
    expect(onSpy).not.toHaveBeenCalled()
  })

  it('turning it off applies without a restart: the running scheduler stops checking', async () => {
    au.__resetForTests(SUPPORTED)
    const stop = au.scheduleUpdateChecks({ launchDelayMs: 1, intervalMs: 10 })
    await tick(30)
    const info = au.setAutoCheckEnabled(false)
    expect(info.autoCheckEnabled).toBe(false)
    expect(storedAutoCheck).toBe(false)
    expect(states().at(-1)).toMatchObject({ autoCheckEnabled: false })
    await tick(5) // let a check already in flight settle
    const calls = fake.checkForUpdates.mock.calls.length
    expect(calls).toBeGreaterThanOrEqual(1)
    await tick(50)
    expect(fake.checkForUpdates.mock.calls.length).toBe(calls)

    // ...and turning it back on resumes periodic checks.
    au.setAutoCheckEnabled(true)
    expect(storedAutoCheck).toBe(true)
    await tick(50)
    stop()
    expect(fake.checkForUpdates.mock.calls.length).toBeGreaterThan(calls)
  })

  it('turning it on (from off) checks right away; turning it off or re-saving on does not', async () => {
    storedAutoCheck = false
    au.__resetForTests(SUPPORTED)
    au.setAutoCheckEnabled(false)
    await tick(5)
    expect(fake.checkForUpdates).not.toHaveBeenCalled()
    au.setAutoCheckEnabled(true)
    await tick(5)
    expect(fake.checkForUpdates).toHaveBeenCalledTimes(1)
    au.setAutoCheckEnabled(true)
    await tick(5)
    expect(fake.checkForUpdates).toHaveBeenCalledTimes(1)
  })

  it('env kill switch: turning the preference on loads no updater and makes no request', async () => {
    storedAutoCheck = false
    au.__resetForTests({ supported: false, reason: 'disabled', detail: 'MUSKEG_DISABLE_UPDATES is set', envName: 'MUSKEG_DISABLE_UPDATES' })
    const info = au.setAutoCheckEnabled(true)
    await tick(10)
    expect(info).toMatchObject({ updatesSupported: false, unsupportedReason: 'disabled' })
    expect(fake.checkForUpdates).not.toHaveBeenCalled()
    expect(onSpy).not.toHaveBeenCalled() // electron-updater never configured
  })

  it('a save failure throws and changes nothing: no broadcast, scheduler keeps the old value', async () => {
    au.__resetForTests(SUPPORTED)
    autoCheckWriteFails = true
    expect(() => au.setAutoCheckEnabled(false)).toThrow('No app configuration')
    expect(au.isAutoCheckEnabled()).toBe(true)
    expect(au.getUpdateInfo().autoCheckEnabled).toBe(true)
    expect(states()).toEqual([])
    const stop = au.scheduleUpdateChecks({ launchDelayMs: 1, intervalMs: 1000 })
    await tick(20)
    stop()
    expect(fake.checkForUpdates).toHaveBeenCalledTimes(1)
  })

  it('a preference read failure falls back to on', () => {
    autoCheckReadFails = true
    au.__resetForTests(SUPPORTED)
    expect(au.isAutoCheckEnabled()).toBe(true)
    expect(au.getUpdateInfo().autoCheckEnabled).toBe(true)
  })
})
