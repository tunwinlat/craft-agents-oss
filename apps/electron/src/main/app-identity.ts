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
  normalizeConfiguredDeepLinkScheme,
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
 * Schemes to register with the OS.
 *
 * Only `muskeghub`, or a configured `CRAFT_DEEPLINK_SCHEME` (multi-instance dev, e.g.
 * `muskeghub1`) in its place so a dev instance never takes over the installed app's scheme.
 * The legacy `craftagents` scheme is never registered: it belongs to upstream Craft Agents,
 * and claiming it made whichever app launched last receive every `craftagents://` link.
 * Legacy links that reach the app another way are still parsed (see `getAppDeepLinkSchemes`).
 */
export function getDeepLinkSchemesToRegister(configuredScheme?: string): string[] {
  if (!configuredScheme?.trim()) return [DEEPLINK_SCHEME]
  // An invalid or reserved override (`https`, `file`, `craftagents`, ...) registers nothing:
  // neither the bad value nor the installed app's `muskeghub`.
  const configured = normalizeConfiguredDeepLinkScheme(configuredScheme)
  return configured ? [configured] : []
}

/** The slice of Electron's `app` that {@link releaseOwnedLegacySchemes} touches (fakeable in tests). */
export interface ProtocolClientApp {
  isDefaultProtocolClient(protocol: string, path?: string, args?: string[]): boolean
  removeAsDefaultProtocolClient(protocol: string, path?: string, args?: string[]): boolean
}

export type LegacySchemeReleaseOutcome =
  /** Another app (or nothing) handles the scheme: left alone. */
  | 'not-owned'
  /** We were the default handler and gave it up. */
  | 'released'
  /** We were the default handler, but the OS call reported failure. */
  | 'release-failed'
  /** We are the default handler, but Electron can't unregister on this platform (Linux). */
  | 'unsupported'

export interface LegacySchemeRelease {
  scheme: string
  outcome: LegacySchemeReleaseOutcome
}

export interface ReleaseLegacySchemesOptions {
  platform: NodeJS.Platform
  /** Dev (`process.defaultApp`): the executable and script the registration points at. */
  devArgs?: [string, string[]]
  /** Defaults to {@link LEGACY_DEEPLINK_SCHEMES}. */
  schemes?: readonly string[]
}

/**
 * Give up a legacy scheme (`craftagents`) that this app still owns from 1.0.0/1.0.1, which
 * claimed it at every launch. Only acts when this executable is the current default handler,
 * so an upstream Craft Agents registration is never touched. Upstream re-registers
 * `craftagents` on its own next launch.
 *
 * `removeAsDefaultProtocolClient` exists on macOS (hands the scheme to the next registered
 * handler, or none) and Windows (deletes our `HKCU\Software\Classes\<scheme>` command).
 * Electron has no Linux implementation, so there it is reported as `unsupported`.
 */
export function releaseOwnedLegacySchemes(app: ProtocolClientApp, options: ReleaseLegacySchemesOptions): LegacySchemeRelease[] {
  const schemes = options.schemes ?? LEGACY_DEEPLINK_SCHEMES
  const [devPath, devArgs] = options.devArgs ?? []
  return schemes.map((scheme) => {
    let owned = false
    try {
      owned = devPath ? app.isDefaultProtocolClient(scheme, devPath, devArgs) : app.isDefaultProtocolClient(scheme)
    } catch {
      owned = false
    }
    if (!owned) return { scheme, outcome: 'not-owned' }
    if (options.platform !== 'darwin' && options.platform !== 'win32') return { scheme, outcome: 'unsupported' }
    let removed = false
    try {
      removed = devPath
        ? app.removeAsDefaultProtocolClient(scheme, devPath, devArgs)
        : app.removeAsDefaultProtocolClient(scheme)
    } catch {
      removed = false
    }
    return { scheme, outcome: removed ? 'released' : 'release-failed' }
  })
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
  app.setName(appNameOverride || PRODUCT_NAME)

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
