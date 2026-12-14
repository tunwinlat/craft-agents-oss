/**
 * Desktop app identity: app name, userData folder and deep-link schemes.
 *
 * Pure decision logic, kept free of `electron` imports so it can be unit-tested;
 * `index.ts` applies the results before `app.whenReady()`.
 */

import { join } from 'path'
import {
  APP_ID,
  DEEPLINK_SCHEME,
  LEGACY_DEEPLINK_SCHEMES,
  LEGACY_PRODUCT_NAME,
  PRODUCT_NAME,
} from '@craft-agent/shared/branding'

/** What `lstat` reports for a path, or null when nothing exists there (not even a dangling link). */
export interface PathKind {
  isDirectory: boolean
  isSymbolicLink: boolean
}

export interface UserDataDecisionInput {
  /** `app.isPackaged`. Dev builds keep Electron's default folder (no legacy data to find). */
  isPackaged: boolean
  /** `CRAFT_APP_NAME` (multi-instance dev). When set, Electron's default is left alone. */
  appNameOverride?: string
  /** `--user-data-dir` was passed: always respect it. */
  hasUserDataSwitch: boolean
  /** `app.getPath('appData')` */
  appDataDir: string
  /** `app.getPath('userData')` as Electron initialised it */
  currentUserDataDir: string
  /** `lstat` without following symlinks; null when the path does not exist at all. */
  lstat: (path: string) => PathKind | null
}

export interface UserDataDecision {
  /** Folder to use for userData */
  dir: string
  /**
   * - `default`: leave Electron's choice (dev, override, explicit switch)
   * - `current`: something already exists at `<appData>/Muskeg Hub`
   * - `legacy`: only a real `<appData>/Craft Agents` directory exists, keep using it
   * - `new`: start in `<appData>/Muskeg Hub`
   */
  source: 'default' | 'current' | 'legacy' | 'new'
}

/**
 * Pick the Electron userData folder for a packaged build.
 *
 * Installs from before the rebrand keep their Chromium storage (local storage,
 * cookies, window state) in `<appData>/Craft Agents`. Use that legacy folder only
 * when it is a real directory (a symlink is never followed) and nothing at all
 * exists at `<appData>/Muskeg Hub` (a dangling symlink counts as existing).
 * Nothing is created, copied, chmod-ed or deleted here.
 */
export function decideUserDataDir(input: UserDataDecisionInput): UserDataDecision {
  if (!input.isPackaged || input.appNameOverride || input.hasUserDataSwitch) {
    return { dir: input.currentUserDataDir, source: 'default' }
  }
  const target = join(input.appDataDir, PRODUCT_NAME)
  if (input.lstat(target) !== null) return { dir: target, source: 'current' }
  const legacy = join(input.appDataDir, LEGACY_PRODUCT_NAME)
  const legacyKind = input.lstat(legacy)
  if (legacyKind && legacyKind.isDirectory && !legacyKind.isSymbolicLink) {
    return { dir: legacy, source: 'legacy' }
  }
  return { dir: target, source: 'new' }
}

/** `fs.lstatSync` adapter for {@link decideUserDataDir}. */
export function lstatPathKind(lstatSync: (path: string) => { isDirectory(): boolean; isSymbolicLink(): boolean }) {
  return (path: string): PathKind | null => {
    try {
      const stat = lstatSync(path)
      return { isDirectory: stat.isDirectory(), isSymbolicLink: stat.isSymbolicLink() }
    } catch {
      return null
    }
  }
}

/**
 * Schemes to register with the OS, primary first.
 *
 * A configured `CRAFT_DEEPLINK_SCHEME` (multi-instance dev, e.g. `craftagents1`)
 * replaces the defaults so a dev instance never takes over the installed app's
 * schemes. Otherwise: `muskeghub` plus the legacy `craftagents`.
 */
export function getDeepLinkSchemesToRegister(configuredScheme?: string): string[] {
  const configured = configuredScheme?.trim().toLowerCase()
  if (configured) return [configured]
  return [DEEPLINK_SCHEME, ...LEGACY_DEEPLINK_SCHEMES]
}

export interface LegacySchemeOwnership {
  /** `app.isDefaultProtocolClient(scheme)`: we already own it */
  isDefaultClient: boolean
  /** `app.getApplicationNameForProtocol('<scheme>://')`: '' when no app handles it */
  currentOwnerName: string
}

/**
 * Claim a legacy scheme (`craftagents`) only if no other app owns it or we already
 * do, so installing Muskeg Hub never hijacks an upstream Craft Agents install.
 * The primary scheme is always claimed.
 */
export function shouldClaimLegacyScheme(ownership: LegacySchemeOwnership): boolean {
  return ownership.isDefaultClient || ownership.currentOwnerName.trim() === ''
}

/** The first `<scheme>://` argument on a command line (Windows/Linux second-instance launch). */
export function findDeepLinkArg(commandLine: readonly string[], schemes: readonly string[]): string | undefined {
  const prefixes = schemes.map((scheme) => `${scheme.toLowerCase()}://`)
  return commandLine.find((arg) => {
    const lower = arg.toLowerCase()
    return prefixes.some((prefix) => lower.startsWith(prefix))
  })
}

/** The slice of Electron's `app` that {@link applyAppIdentity} touches (fakeable in tests). */
export interface IdentityApp {
  readonly isPackaged: boolean
  readonly commandLine: { hasSwitch(name: string): boolean }
  setName(name: string): void
  getPath(name: 'appData' | 'userData'): string
  setPath(name: 'userData', path: string): void
  setAppUserModelId(id: string): void
}

export interface ApplyAppIdentityOptions {
  env: Record<string, string | undefined>
  platform: NodeJS.Platform
  lstat: (path: string) => PathKind | null
}

/**
 * Apply the app identity at module top level, before `app.whenReady()` and before
 * `requestSingleInstanceLock()` (the lock lives in the userData folder). Order:
 * `setName` → `setPath('userData')` → Windows AppUserModelID.
 */
export function applyAppIdentity(app: IdentityApp, options: ApplyAppIdentityOptions): UserDataDecision {
  const appNameOverride = options.env.CRAFT_APP_NAME?.trim() || undefined
  // Electron derives the default userData folder from the app name. Unpackaged runs
  // (dev, source-built thin clients) have always used the folder Electron picked from
  // package.json before any rename, so read it first and keep it after setName.
  const userDataBeforeName = app.getPath('userData')
  app.setName(appNameOverride || PRODUCT_NAME)
  if (!app.isPackaged && app.getPath('userData') !== userDataBeforeName) {
    app.setPath('userData', userDataBeforeName)
  }

  const decision = decideUserDataDir({
    isPackaged: app.isPackaged,
    appNameOverride,
    hasUserDataSwitch: app.commandLine.hasSwitch('user-data-dir'),
    appDataDir: app.getPath('appData'),
    currentUserDataDir: app.getPath('userData'),
    lstat: options.lstat,
  })
  if (decision.source !== 'default' && decision.dir !== app.getPath('userData')) {
    app.setPath('userData', decision.dir)
  }

  // Must equal electron-builder's appId (NSIS shortcuts carry it) for toasts and taskbar grouping.
  if (options.platform === 'win32' && app.isPackaged) {
    app.setAppUserModelId(APP_ID)
  }
  return decision
}
