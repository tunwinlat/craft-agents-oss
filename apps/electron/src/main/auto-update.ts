/**
 * In-app updates (electron-updater, GitHub provider).
 *
 * ── Per-platform behaviour ────────────────────────────────────────────────────
 * - Windows (NSIS x64, packaged): checks the GitHub feed, downloads the new NSIS installer in the
 *   background, and on "Restart to update" (or the next normal quit) runs it silently and relaunches.
 * - Linux (AppImage x64, packaged, running from the mounted AppImage — see gate below): downloads the
 *   new AppImage and replaces the file named by `APPIMAGE` on install/quit.
 * - Linux deb/rpm/tar or any run without `APPIMAGE`: unsupported (`not-appimage`). Those builds
 *   update through their own package channel.
 * - macOS: unsupported (`platform`). Unsigned macOS builds can't auto-update. No network, no
 *   electron-updater instance is ever created.
 * - Dev / unpacked (`electron .`, `!app.isPackaged`): unsupported (`dev`).
 * - Web UI / standalone server: never reaches this module. The server registers stub update
 *   handlers that report `unsupportedReason: 'web'` (see server-core `update-unsupported.ts`).
 *
 * ── Support gate ──────────────────────────────────────────────────────────────
 * Updates are active only when ALL of these hold (see evaluateUpdateSupport):
 *   1. no kill switch: `MUSKEG_DISABLE_UPDATES` / legacy `CRAFT_DISABLE_UPDATES` set to 1/true/yes
 *      (the env-alias layer folds MUSKEG_* into CRAFT_* at startup, so both are checked);
 *   2. `app.isPackaged`;
 *   3. platform is win32, or linux running from a mounted AppImage: `APPIMAGE` and `APPDIR` set,
 *      `process.execPath` under `APPDIR`, and `APPIMAGE` an existing regular `*.AppImage` file
 *      (AppImageUpdater deletes/replaces that file on install, so it must be the real one);
 *   4. `<resourcesPath>/app-update.yml` exists (electron-builder writes it only when the build has a
 *      `publish` config).
 * When the gate fails, every entry point (check, launch check, periodic scheduler, install) is a
 * no-op: `electron-updater` is not even imported, so no network request is possible, and
 * UpdateInfo reports `updatesSupported: false` plus `unsupportedReason`.
 *
 * ── Channel policy ────────────────────────────────────────────────────────────
 * Single `latest` channel (latest.yml on Windows, latest-linux.yml on Linux). `allowPrerelease` is
 * true only when the running version itself has a semver prerelease suffix (e.g. 1.1.0-beta.1).
 * Stable builds therefore only see the GitHub release marked "Latest" (published, not prerelease,
 * not draft). `allowDowngrade = false`. The update channel is never set explicitly because doing so
 * flips `allowDowngrade` to true inside electron-updater.
 *
 * ── Automatic checks preference ───────────────────────────────────────────────
 * Settings → About → "Check for updates automatically" (config.json `autoUpdateChecks`, default on).
 * When off, the launch and periodic checks are skipped; the timers keep running and re-read the
 * preference each time they fire, so the change applies without a restart; turning it back on
 * also checks right away. A manual check (Check Now, app menu) runs whatever the switch says.
 * The env kill switch above wins over everything: with it set, electron-updater is never loaded,
 * nothing checks (Check Now is hidden too) and the switch shows off and disabled.
 *
 * ── Flow ──────────────────────────────────────────────────────────────────────
 * index.ts calls scheduleUpdateChecks(): first check ~10 s after launch, then every 6 h. Manual
 * checks come from Settings → About and the app menu. Concurrent checks are coalesced into one.
 * A newer version is downloaded in the background unless the user dismissed that exact version
 * (manual checks download regardless). When the download is ready the UI offers "Restart to
 * update". `autoInstallOnAppQuit = true`: a downloaded update also installs on the next normal quit.
 * Failures set `downloadState: 'error'` with a short user-safe message; the next manual or
 * periodic check retries. There is no automatic retry loop.
 *
 * Integrity: installers are unsigned for 1.0.x. electron-updater verifies the sha512 from the
 * latest*.yml fetched over HTTPS from github.com. Windows Authenticode verification only runs when
 * app-update.yml carries `publisherName`, which electron-builder omits for unsigned builds.
 */

import { app, BrowserWindow } from 'electron'
import * as fs from 'fs'
import * as path from 'path'
import type { AppUpdater, UpdateInfo as ElectronUpdateInfo, ProgressInfo } from 'electron-updater'
import { mainLog, autoUpdateLog } from './logger'
import { getAppVersion } from '@craft-agent/shared/version'
import {
  getDismissedUpdateVersion,
  clearDismissedUpdateVersion,
  getAutoUpdateChecksEnabled,
  setAutoUpdateChecksEnabled,
} from '@craft-agent/shared/config'
import { RPC_CHANNELS, type UpdateInfo } from '../shared/types'
import type { EventSink } from '@craft-agent/server-core/transport'

// ─── Support gate ─────────────────────────────────────────────────────────────

export type UnsupportedReason = NonNullable<UpdateInfo['unsupportedReason']>

export type UpdateSupport =
  | { supported: true; feedPath: string }
  | { supported: false; reason: UnsupportedReason; detail: string; /** The kill-switch env var that is set (reason 'disabled'). */ envName?: string }

export interface UpdateSupportInput {
  isPackaged: boolean
  platform: NodeJS.Platform
  env: Record<string, string | undefined>
  resourcesPath: string | undefined
  /** process.execPath — must live under APPDIR for an AppImage run. */
  execPath: string
  /** Any existing path (used for app-update.yml). */
  fileExists: (p: string) => boolean
  /** Existing regular file after following symlinks (used for APPIMAGE). */
  isRegularFile: (p: string) => boolean
}

/** Env names that switch updates off (MUSKEG_ is the current prefix, CRAFT_ the legacy one). */
export const KILL_SWITCH_ENV = ['MUSKEG_DISABLE_UPDATES', 'CRAFT_DISABLE_UPDATES'] as const

function isTruthyEnv(value: string | undefined): boolean {
  if (!value) return false
  return ['1', 'true', 'yes'].includes(value.trim().toLowerCase())
}

/**
 * Pure support check. Order matters only for which reason is reported when several apply:
 * kill switch → dev → platform → AppImage → feed file.
 */
export function evaluateUpdateSupport(input: UpdateSupportInput): UpdateSupport {
  const killSwitch = KILL_SWITCH_ENV.find(name => isTruthyEnv(input.env[name]))
  if (killSwitch) {
    return { supported: false, reason: 'disabled', detail: `${killSwitch} is set`, envName: killSwitch }
  }
  if (!input.isPackaged) {
    return { supported: false, reason: 'dev', detail: 'app is not packaged' }
  }
  if (input.platform !== 'win32' && input.platform !== 'linux') {
    return { supported: false, reason: 'platform', detail: `platform ${input.platform} is not supported` }
  }
  if (input.platform === 'linux') {
    const problem = appImageProblem(input)
    if (problem) return { supported: false, reason: 'not-appimage', detail: problem }
  }
  if (!input.resourcesPath) {
    return { supported: false, reason: 'no-feed', detail: 'resourcesPath is unknown' }
  }
  const feedPath = path.join(input.resourcesPath, 'app-update.yml')
  if (!input.fileExists(feedPath)) {
    return { supported: false, reason: 'no-feed', detail: `${feedPath} does not exist` }
  }
  return { supported: true, feedPath }
}

/**
 * AppImageUpdater replaces (unlinks) the file named by APPIMAGE at install time, so only trust it
 * when this process really runs from a mounted AppImage: APPIMAGE and APPDIR are set, the
 * executable lives under APPDIR, and APPIMAGE is an existing regular file named *.AppImage.
 * Returns a log-only description of the first failed condition, or null when all hold.
 */
function appImageProblem(input: UpdateSupportInput): string | null {
  const appImage = input.env.APPIMAGE
  const appDir = input.env.APPDIR
  if (!appImage) return 'APPIMAGE is not set'
  if (!appDir) return 'APPDIR is not set'
  const rel = path.relative(path.resolve(appDir), path.resolve(input.execPath))
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    return 'the executable is not inside APPDIR'
  }
  if (!/\.appimage$/i.test(appImage)) return 'APPIMAGE does not name an .AppImage file'
  if (!input.isRegularFile(appImage)) return 'APPIMAGE is not an existing regular file'
  return null
}

/** True when the version has a semver prerelease component (1.1.0-beta.1, not 1.0.1+build). */
export function isPrereleaseVersion(version: string): boolean {
  return /^v?\d+\.\d+\.\d+-[0-9A-Za-z.-]+/.test(version.trim())
}

let cachedSupport: UpdateSupport | null = null

/** Current support state, evaluated once per process (inputs can't change at runtime). */
export function getUpdateSupport(): UpdateSupport {
  if (!cachedSupport) {
    cachedSupport = evaluateUpdateSupport({
      isPackaged: app.isPackaged,
      platform: process.platform,
      env: process.env,
      resourcesPath: process.resourcesPath,
      execPath: process.execPath,
      fileExists: p => {
        try {
          return fs.existsSync(p)
        } catch {
          return false
        }
      },
      isRegularFile: p => {
        try {
          return fs.statSync(p).isFile()
        } catch {
          return false
        }
      },
    })
    if (cachedSupport.supported) {
      autoUpdateLog.info(`In-app updates enabled (feed: ${cachedSupport.feedPath})`)
    } else {
      autoUpdateLog.info(
        `In-app updates unsupported (${cachedSupport.reason}: ${cachedSupport.detail}); no update requests will be made`,
      )
    }
  }
  return cachedSupport
}

// ─── Automatic checks preference ──────────────────────────────────────────────

let autoCheckPreference: boolean | null = null

/** The user's "Check for updates automatically" preference (default true), read once then cached. */
export function isAutoCheckEnabled(): boolean {
  if (autoCheckPreference === null) {
    try {
      autoCheckPreference = getAutoUpdateChecksEnabled()
    } catch (error) {
      autoUpdateLog.warn('Could not read the automatic update check preference; using the default (on)', error)
      autoCheckPreference = true
    }
  }
  return autoCheckPreference
}

/**
 * Whether an automatic (launch or periodic) check may run now. Pure, for tests and the scheduler.
 * Manual checks never consult this: they only need `support.supported`.
 */
export function shouldRunAutomaticCheck(support: UpdateSupport, autoCheckEnabled: boolean): boolean {
  return support.supported && autoCheckEnabled
}

/**
 * Persist the preference and apply it at once: the next launch/periodic tick honours it.
 * Turning it off lets an automatic check already in flight finish, and keeps an update that is
 * already downloaded (it still installs on quit). Turning it back on starts an automatic check
 * right away (never on an unsupported build, so never with the env kill switch set).
 * Returns the updated UpdateInfo (also broadcast to every window). If the preference can't be
 * saved, throws and leaves the running state unchanged (the renderer reverts and shows a toast).
 */
export function setAutoCheckEnabled(enabled: boolean): UpdateInfo {
  const wasEnabled = isAutoCheckEnabled()
  setAutoUpdateChecksEnabled(enabled) // throws before any in-memory change
  autoCheckPreference = enabled
  autoUpdateLog.info(`Automatic update checks turned ${enabled ? 'on' : 'off'}`)
  broadcastUpdateInfo()
  if (enabled && !wasEnabled && shouldRunAutomaticCheck(getUpdateSupport(), enabled)) {
    checkForUpdates({ autoDownload: true, trigger: 'periodic' }).catch(err =>
      mainLog.error('[auto-update] Check after turning automatic checks on failed:', err),
    )
  }
  return getUpdateInfo()
}

/** Test hook: reset all module state; optionally force the gate result. */
export function __resetForTests(support: UpdateSupport | null = null, autoCheck: boolean | null = null): void {
  cachedSupport = support
  autoCheckPreference = autoCheck
  updaterPromise = null
  inFlightCheck = null
  activeCheckTrigger = 'manual'
  lastBroadcastPercent = -1
  updateInfo = initialUpdateInfo()
  __isUpdating = false
}

// ─── Module state ─────────────────────────────────────────────────────────────

function initialUpdateInfo(): UpdateInfo {
  return {
    available: false,
    currentVersion: getAppVersion(),
    latestVersion: null,
    downloadState: 'idle',
    downloadProgress: 0,
  }
}

let updateInfo: UpdateInfo = initialUpdateInfo()

let eventSink: EventSink | null = null

// Flag to indicate update is in progress — used to prevent force exit during quitAndInstall
let __isUpdating = false

// Hook fired immediately before quitAndInstall, while BrowserWindows still exist.
// electron-updater destroys windows between quitAndInstall and before-quit firing,
// so the regular before-quit save site would see an empty array.
let beforeUpdateQuitHook: (() => void) | null = null

// Hook fired (awaited) immediately before quitAndInstall, AFTER the window
// snapshot. index.ts uses it to flush sessions + release resources BEFORE the
// installer quit, so before-quit no longer needs to preventDefault (which
// cancelled Squirrel.Mac's quit and left the update downloaded-but-not-installed).
let beforeUpdateInstallHook: (() => Promise<void>) | null = null

// Hook fired when quitAndInstall throws AFTER beforeUpdateInstallHook already tore
// the app down (sessions flushed, services disposed, lock released, isQuitting set).
// The process cannot safely keep running at that point — index.ts uses this to
// inform the user and relaunch into a fresh process instead of leaving a zombie
// app whose next quit would skip the flush entirely (#891).
let installQuitFailedHook: (() => void) | null = null

/** Which kind of check is running; decides whether a dismissed version is downloaded. */
type CheckTrigger = 'manual' | 'launch' | 'periodic'
let activeCheckTrigger: CheckTrigger = 'manual'
let activeCheckAutoDownload = true

let inFlightCheck: Promise<UpdateInfo> | null = null
let updaterPromise: Promise<AppUpdater> | null = null
let lastBroadcastPercent = -1

export function setBeforeUpdateQuitHook(fn: () => void): void {
  beforeUpdateQuitHook = fn
}

export function setBeforeUpdateInstallHook(fn: () => Promise<void>): void {
  beforeUpdateInstallHook = fn
}

export function setInstallQuitFailedHook(fn: () => void): void {
  installQuitFailedHook = fn
}

/** True while quitAndInstall is running (main process must not force-exit). */
export function isUpdating(): boolean {
  return __isUpdating
}

export function setAutoUpdateEventSink(sink: EventSink): void {
  eventSink = sink
}

/** Snapshot of the update state, including the support gate result. */
export function getUpdateInfo(): UpdateInfo {
  const support = getUpdateSupport()
  const autoCheckEnabled = isAutoCheckEnabled()
  if (!support.supported) {
    return {
      ...updateInfo,
      available: false,
      latestVersion: null,
      downloadState: 'idle',
      downloadProgress: 0,
      checking: false,
      error: undefined,
      updatesSupported: false,
      unsupportedReason: support.reason,
      autoCheckEnabled,
      ...(support.reason === 'disabled' && support.envName ? { disabledByEnv: support.envName } : {}),
    }
  }
  return { ...updateInfo, updatesSupported: true, autoCheckEnabled }
}

function setState(patch: Partial<UpdateInfo>): void {
  updateInfo = { ...updateInfo, ...patch }
  broadcastUpdateInfo()
}

/** Push the full UpdateInfo on `update:available` (every state transition). */
function broadcastUpdateInfo(): void {
  if (!eventSink) return
  eventSink(RPC_CHANNELS.update.AVAILABLE, { to: 'all' }, getUpdateInfo())
}

/** Push download progress (integer percent) on `update:downloadProgress`, once per percent. */
function broadcastDownloadProgress(percent: number): void {
  if (!eventSink || percent === lastBroadcastPercent) return
  lastBroadcastPercent = percent
  eventSink(RPC_CHANNELS.update.DOWNLOAD_PROGRESS, { to: 'all' }, percent)
}

// ─── User-safe errors ─────────────────────────────────────────────────────────

const NETWORK_ERROR_CODES = new Set([
  'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENETUNREACH',
  'EHOSTUNREACH', 'ECONNABORTED', 'EPIPE',
])

/**
 * Map an electron-updater / network error to a short message safe to show in the UI.
 * Raw errors (which can contain stacks, feed XML and URLs) only go to the log.
 */
export function toUserSafeUpdateError(error: unknown): string {
  const err = (error ?? {}) as { code?: unknown; message?: unknown; statusCode?: unknown }
  const code = typeof err.code === 'string' ? err.code : ''
  const message = typeof err.message === 'string' ? err.message : String(error ?? '')
  const status = typeof err.statusCode === 'number' ? err.statusCode : undefined

  if (
    code === 'ERR_UPDATER_LATEST_VERSION_NOT_FOUND' ||
    code === 'ERR_UPDATER_NO_PUBLISHED_VERSIONS' ||
    code === 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND' ||
    code === 'ERR_UPDATER_RELEASE_NOT_FOUND' ||
    code === 'ERR_UPDATER_ASSET_NOT_FOUND' ||
    /No published versions/i.test(message)
  ) {
    return 'No published update was found. Try again later.'
  }
  if (
    code === 'ERR_UPDATER_INVALID_RELEASE_FEED' ||
    code === 'ERR_UPDATER_INVALID_UPDATE_INFO' ||
    code === 'ERR_UPDATER_NO_FILES_PROVIDED' ||
    code === 'ERR_UPDATER_NO_CHECKSUM' ||
    code.startsWith('ERR_XML_')
  ) {
    return "The update information couldn't be read. Try again later."
  }
  if (
    code === 'ERR_UPDATER_INVALID_SIGNATURE' ||
    code === 'ERR_CHECKSUM_MISMATCH' ||
    /checksum mismatch/i.test(message)
  ) {
    return 'The downloaded update failed verification and was discarded.'
  }
  if (code === 'ERR_UPDATER_OLD_FILE_NOT_FOUND') {
    return 'The running app file could not be found, so it cannot be updated in place.'
  }
  if (NETWORK_ERROR_CODES.has(code) || /net::ERR_|getaddrinfo|socket hang up|timed? ?out/i.test(message)) {
    return "Couldn't reach the update server. Check your connection and try again."
  }
  if (status !== undefined || code.startsWith('HTTP_ERROR_')) {
    const n = status ?? Number(code.slice('HTTP_ERROR_'.length))
    return Number.isFinite(n)
      ? `The update server returned an error (HTTP ${n}). Try again later.`
      : 'The update server returned an error. Try again later.'
  }
  if (code === 'ENOSPC') {
    return 'Not enough disk space to download the update.'
  }
  if (code === 'EACCES' || code === 'EPERM') {
    return "The update couldn't be saved because of a file permission problem."
  }
  return 'The update failed. Try again later.'
}

// ─── electron-updater (lazy, supported builds only) ───────────────────────────

/**
 * Load and configure electron-updater. Only called after the gate passed: importing it on an
 * unsupported build would be harmless, but not importing it makes "no network" structural.
 */
function getUpdater(): Promise<AppUpdater> {
  if (!updaterPromise) {
    updaterPromise = import('electron-updater').then(mod => {
      const updater = mod.autoUpdater
      configureUpdater(updater)
      return updater
    })
    // A failed import must not poison every later check.
    updaterPromise.catch(() => {
      updaterPromise = null
    })
  }
  return updaterPromise
}

function configureUpdater(updater: AppUpdater): void {
  // Downloads are started explicitly in onUpdateAvailable so a dismissed version isn't fetched.
  updater.autoDownload = false
  // A downloaded update installs on the next normal quit even without "Restart to update".
  updater.autoInstallOnAppQuit = true
  updater.allowPrerelease = isPrereleaseVersion(app.getVersion())
  updater.allowDowngrade = false
  updater.logger = {
    info: (msg: unknown) => mainLog.info('[electron-updater]', msg),
    warn: (msg: unknown) => mainLog.warn('[electron-updater]', msg),
    error: (msg: unknown) => mainLog.error('[electron-updater]', msg),
    debug: (msg: unknown) => mainLog.debug('[electron-updater:debug]', msg),
  }
  autoUpdateLog.info('electron-updater configured', {
    allowPrerelease: updater.allowPrerelease,
    allowDowngrade: updater.allowDowngrade,
    autoInstallOnAppQuit: updater.autoInstallOnAppQuit,
  })

  updater.on('checking-for-update', () => {
    mainLog.info('[auto-update] Checking for updates...')
  })
  updater.on('update-available', (info: ElectronUpdateInfo) => onUpdateAvailable(updater, info))
  updater.on('update-not-available', (info: ElectronUpdateInfo) => {
    mainLog.info(`[auto-update] Already up to date (latest: ${info.version})`)
    setState({
      available: false,
      latestVersion: info.version,
      downloadState: 'idle',
      downloadProgress: 0,
      checking: false,
      lastCheckedAt: Date.now(),
      error: undefined,
    })
  })
  updater.on('download-progress', (progress: ProgressInfo) => {
    const percent = Math.max(0, Math.min(100, Math.round(progress.percent)))
    updateInfo = { ...updateInfo, downloadProgress: percent }
    broadcastDownloadProgress(percent)
  })
  updater.on('update-downloaded', (info: ElectronUpdateInfo) => {
    autoUpdateLog.info(`Update downloaded: v${info.version}`)
    setState({
      available: true,
      latestVersion: info.version,
      downloadState: 'ready',
      downloadProgress: 100,
      checking: false,
      error: undefined,
    })
    // Rebuild menu to show "Install Update..." option
    void import('./menu').then(m => m.rebuildMenu()).catch(err => {
      mainLog.warn('[auto-update] Failed to rebuild menu after download:', err)
    })
  })
  updater.on('error', (error: Error) => onUpdaterError(error))
}

function onUpdateAvailable(updater: AppUpdater, info: ElectronUpdateInfo): void {
  autoUpdateLog.info(`Update available: ${updateInfo.currentVersion} → ${info.version}`)

  const dismissed = activeCheckTrigger !== 'manual' && getDismissedUpdateVersion() === info.version
  const shouldDownload = activeCheckAutoDownload && !dismissed
  if (dismissed) {
    mainLog.info(`[auto-update] ${info.version} was dismissed; not downloading on ${activeCheckTrigger} check`)
  }

  lastBroadcastPercent = -1
  setState({
    available: true,
    latestVersion: info.version,
    downloadState: shouldDownload ? 'downloading' : 'idle',
    downloadProgress: 0,
    checking: false,
    lastCheckedAt: Date.now(),
    error: undefined,
  })

  if (shouldDownload) {
    // electron-updater dedupes concurrent downloads and reuses a valid cached file (then emits
    // update-downloaded without re-downloading). Failures also arrive on the 'error' event.
    updater.downloadUpdate().catch(error => onUpdaterError(error))
  }
}

function onUpdaterError(error: unknown): void {
  // Full detail (stack, feed XML, URLs) goes to the log only; the UI gets a fixed string.
  autoUpdateLog.error('electron-updater error', error)
  const message = toUserSafeUpdateError(error)
  // electron-updater reports most failures twice (the 'error' event plus a rejected promise).
  if (updateInfo.downloadState === 'error' && !updateInfo.checking && updateInfo.error === message) return
  setState({
    downloadState: 'error',
    checking: false,
    error: message,
    ...(updateInfo.checking ? { lastCheckedAt: Date.now() } : {}),
  })
}

/**
 * After a manual check joined a launch/periodic check that skipped a dismissed version:
 * start that download now. No new feed request (electron-updater still holds the check result).
 */
async function startPendingDownload(info: UpdateInfo): Promise<UpdateInfo> {
  if (!info.available || info.downloadState !== 'idle' || !info.latestVersion) return info
  const updater = await getUpdater()
  lastBroadcastPercent = -1
  setState({ downloadState: 'downloading', downloadProgress: 0, error: undefined })
  updater.downloadUpdate().catch(error => onUpdaterError(error))
  return getUpdateInfo()
}

// ─── Exported API ─────────────────────────────────────────────────────────────

interface CheckOptions {
  /** If false, only check; never start a download (default: true). */
  autoDownload?: boolean
  /** What started the check. Non-manual checks skip downloading a dismissed version. Default: manual. */
  trigger?: CheckTrigger
}

/**
 * Check for updates. Returns the UpdateInfo after the check settles.
 * - Unsupported build: returns immediately, no electron-updater, no network.
 * - A check already in flight: returns that check's promise (coalesced).
 * - Download in progress / ready / installing: returns the current state without a new request.
 */
export function checkForUpdates(options: CheckOptions = {}): Promise<UpdateInfo> {
  const support = getUpdateSupport()
  if (!support.supported) {
    return Promise.resolve(getUpdateInfo())
  }
  if (inFlightCheck) {
    autoUpdateLog.info('Update check already in progress; joining it')
    if ((options.trigger ?? 'manual') === 'manual' && (options.autoDownload ?? true)) {
      // A manual check must download even a dismissed version (the UI has no separate Download
      // button). Upgrade the running check; if it already skipped the download, start it after.
      activeCheckTrigger = 'manual'
      activeCheckAutoDownload = true
      return inFlightCheck.then(info => startPendingDownload(info))
    }
    return inFlightCheck
  }
  if (updateInfo.downloadState === 'downloading' || updateInfo.downloadState === 'ready' || updateInfo.downloadState === 'installing') {
    autoUpdateLog.info(`Skipping update check while download state is ${updateInfo.downloadState}`)
    return Promise.resolve(getUpdateInfo())
  }

  activeCheckTrigger = options.trigger ?? 'manual'
  activeCheckAutoDownload = options.autoDownload ?? true
  setState({ checking: true, error: undefined, ...(updateInfo.downloadState === 'error' ? { downloadState: 'idle' as const } : {}) })

  const run = (async (): Promise<UpdateInfo> => {
    try {
      const updater = await getUpdater()
      const result = await updater.checkForUpdates()
      if (result == null) {
        // electron-updater declined to check (isUpdaterActive false). Shouldn't happen past the gate.
        autoUpdateLog.warn('electron-updater skipped the check (updater inactive)')
        setState({ checking: false, lastCheckedAt: Date.now() })
      }
    } catch (error) {
      // electron-updater also emits 'error' for check failures; onUpdaterError is idempotent.
      onUpdaterError(error)
    } finally {
      if (updateInfo.checking) setState({ checking: false })
    }
    return getUpdateInfo()
  })()

  inFlightCheck = run
  void run.finally(() => {
    if (inFlightCheck === run) inFlightCheck = null
  })
  return run
}

/**
 * Install the downloaded update and restart the app (quitAndInstall).
 * - Windows: runs the NSIS installer silently, then relaunches.
 * - Linux AppImage: replaces the file at APPIMAGE, then relaunches.
 */
export async function installUpdate(): Promise<void> {
  if (!getUpdateSupport().supported || updateInfo.downloadState !== 'ready') {
    throw new Error('No update ready to install')
  }
  const updater = await getUpdater()

  autoUpdateLog.info('Installing update and restarting...')
  setState({ downloadState: 'installing' })

  // Clear dismissed version since user is explicitly updating
  clearDismissedUpdateVersion()

  // Set flag to prevent force exit from breaking electron-updater's shutdown sequence
  __isUpdating = true

  autoUpdateLog.info('installUpdate pre-quit', {
    electronWindowCount: BrowserWindow.getAllWindows().length,
    downloadState: updateInfo.downloadState,
    latestVersion: updateInfo.latestVersion,
  })

  // Snapshot window state BEFORE quitAndInstall — electron-updater destroys
  // BrowserWindows between this call and before-quit firing.
  try {
    beforeUpdateQuitHook?.()
  } catch (err) {
    autoUpdateLog.error('beforeUpdateQuit hook failed', err)
  }

  // Run the app's quit cleanup (session flush, timers, lock release) BEFORE the installer hands off (#891).
  try {
    await beforeUpdateInstallHook?.()
  } catch (err) {
    autoUpdateLog.error('beforeUpdateInstall cleanup hook failed', err)
  }

  try {
    // isSilent=false shows the installer UI on Windows if needed (fallback)
    // isForceRunAfter=true ensures the app relaunches after install
    updater.quitAndInstall(false, true)
  } catch (error) {
    __isUpdating = false
    autoUpdateLog.error('quitAndInstall failed', error)
    setState({ downloadState: 'error', error: toUserSafeUpdateError(error) })
    // beforeUpdateInstallHook already tore the app down — recover via the relaunch hook (#891).
    try {
      installQuitFailedHook?.()
    } catch (hookErr) {
      autoUpdateLog.error('installQuitFailed hook failed', hookErr)
    }
    throw error
  }
}

export interface UpdateOnLaunchResult {
  action: 'none' | 'skipped' | 'ready' | 'downloading' | 'unsupported'
  reason?: string
  version?: string | null
}

/**
 * The launch check: like a manual check, but a dismissed version is neither downloaded nor announced.
 * Skipped when automatic checks are turned off in Settings.
 */
export async function checkForUpdatesOnLaunch(): Promise<UpdateOnLaunchResult> {
  const support = getUpdateSupport()
  if (!support.supported) {
    return { action: 'unsupported', reason: support.reason }
  }
  if (!shouldRunAutomaticCheck(support, isAutoCheckEnabled())) {
    autoUpdateLog.info('Automatic update checks are off; skipping the launch check')
    return { action: 'skipped', reason: 'auto-check-off' }
  }
  autoUpdateLog.info('Checking for updates on launch...')
  const info = await checkForUpdates({ autoDownload: true, trigger: 'launch' })

  if (!info.available) return { action: 'none' }

  if (getDismissedUpdateVersion() === info.latestVersion) {
    mainLog.info(`[auto-update] Update ${info.latestVersion} was dismissed, skipping notification`)
    return { action: 'skipped', reason: 'dismissed', version: info.latestVersion }
  }
  if (info.downloadState === 'ready') return { action: 'ready', version: info.latestVersion }
  return { action: 'downloading', version: info.latestVersion }
}

export const UPDATE_LAUNCH_DELAY_MS = 10_000
export const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000

/**
 * Start the launch check (after `launchDelayMs`) and the periodic check (every `intervalMs`).
 * Returns a stop function that clears both timers (call it on quit). On unsupported builds no
 * timer is created and the stop function is a no-op. Each tick re-reads the automatic-checks
 * preference, so turning it off or on in Settings applies without a restart.
 */
export function scheduleUpdateChecks(
  opts: { launchDelayMs?: number; intervalMs?: number } = {},
): () => void {
  const support = getUpdateSupport()
  if (!support.supported) {
    mainLog.info(`[auto-update] Not scheduling update checks (${support.reason})`)
    return () => {}
  }
  const launchDelayMs = opts.launchDelayMs ?? UPDATE_LAUNCH_DELAY_MS
  const intervalMs = opts.intervalMs ?? UPDATE_CHECK_INTERVAL_MS

  let interval: ReturnType<typeof setInterval> | null = null
  const launch: ReturnType<typeof setTimeout> | null = setTimeout(() => {
    checkForUpdatesOnLaunch().catch(err => mainLog.error('[auto-update] Launch check failed:', err))
  }, launchDelayMs)
  interval = setInterval(() => {
    if (!shouldRunAutomaticCheck(getUpdateSupport(), isAutoCheckEnabled())) {
      autoUpdateLog.info('Automatic update checks are off; skipping the periodic check')
      return
    }
    checkForUpdates({ autoDownload: true, trigger: 'periodic' }).catch(err =>
      mainLog.error('[auto-update] Periodic check failed:', err),
    )
  }, intervalMs)
  // Don't keep the process alive just for update checks.
  launch.unref?.()
  interval.unref?.()

  return () => {
    clearTimeout(launch)
    if (interval) clearInterval(interval)
    interval = null
  }
}
