/**
 * Linux AppImage sandbox preflight (#89).
 *
 * The AppImage no longer ships `--no-sandbox` in its desktop entry, so Chromium's namespace sandbox runs
 * wherever the host allows it. Where it can't (Ubuntu 23.10+ restricts unprivileged user namespaces
 * through AppArmor; some hosts disable them), electron-builder's stock AppRun adds `--no-sandbox` by
 * itself, because its probe `unshare -Ur true` fails. Measured on ubuntu-24.04 with the default
 * restriction (docs/releasing.md, "Linux sandbox check"): the probe fails there, so the app starts
 * unsandboxed and silently. A start without the flag and without AppRun dies with Chromium's SUID-sandbox
 * FATAL before any JS runs, so there is nothing for this module to do on that path.
 *
 * This runs in the main process once Electron is ready, before any window exists. When the sandbox is
 * off on a host where it can't work and the user has not opted in, it asks: Quit (the default), continue
 * this time, or always.
 *
 * Opt-in: `ELECTRON_DISABLE_SANDBOX` (Electron's own switch, honoured by the binary before any JS, and
 * kept by an in-app update's relaunch because electron-updater passes `process.env` on) or the "always"
 * marker file in the user data directory. A launcher's `--no-sandbox` is NOT an opt-in on such a host:
 * the stock AppRun injects the same flag, so the two can't be told apart.
 *
 * Pure decision logic plus injected I/O, so it is unit-tested without Electron (linux-sandbox.test.ts).
 */

export const NO_SANDBOX_FLAG = '--no-sandbox'
/** Electron's own switch, read natively before JS runs. Documented in the README. */
export const ENV_ELECTRON_DISABLE_SANDBOX = 'ELECTRON_DISABLE_SANDBOX'
/**
 * Test-only. The single accepted value is `quit`: the dialog is skipped and Quit is chosen, so a headless
 * CI run can see the "can't start sandboxed" outcome. It can never select a continue path.
 * Set it as `MUSKEG_TEST_SANDBOX_DIALOG`: the app folds `MUSKEG_*` into `CRAFT_*` and deletes the
 * original before this runs (packages/shared/src/config/env-aliases.ts), so the check reads `CRAFT_*`.
 */
export const ENV_TEST_DIALOG = 'CRAFT_TEST_SANDBOX_DIALOG'
/** Name of the "always continue without the sandbox" marker inside the user data directory. */
export const MARKER_FILE = 'allow-no-sandbox'

export const SYSCTL_RESTRICT_USERNS = '/proc/sys/kernel/apparmor_restrict_unprivileged_userns'
export const APPARMOR_CURRENT_PATHS = ['/proc/self/attr/apparmor/current', '/proc/self/attr/current'] as const

export type UsernsProbe = 'ok' | 'fail' | 'unknown'

export interface HostFacts {
  platform: NodeJS.Platform
  /**
   * A packaged Linux build (`app.isPackaged`): the AppImage, and an extracted one run through its AppRun,
   * which has no `APPIMAGE` set but gets the same injected flag. Dev and source runs are not packaged.
   */
  isPackaged: boolean
  /**
   * Chromium's sandbox is disabled on the command line: `app.commandLine.hasSwitch('no-sandbox')`, which
   * also covers `--no-sandbox=1` and `-no-sandbox`, not only the exact string.
   */
  noSandboxSwitch: boolean
  env: Readonly<Record<string, string | undefined>>
  /** Value of kernel.apparmor_restrict_unprivileged_userns: '1', '0', or null when the sysctl is absent. */
  restrictUserns: string | null
  /** Name of the AppArmor profile this process is confined by; null when unconfined or not applicable. */
  appArmorProfile: string | null
  /** `unshare -Ur true`: the probe electron-builder's AppRun uses. 'unknown': no `unshare`, or it timed out. */
  usernsProbe: UsernsProbe
  /** The "always" marker exists. */
  markerPresent: boolean
  /** Full path of the marker file (in the user data directory, which can differ per install). */
  markerPath: string
}

export type SandboxDecision =
  | { action: 'proceed'; reason: string; unsandboxed: boolean }
  /** The sandbox is off on a host where it can't work, and nobody opted in. */
  | { action: 'prompt' }

/**
 * True when Chromium's namespace sandbox can't be expected to work on this host: AppArmor restricts user
 * namespaces and this process is not under a profile that allows them, or the AppRun probe didn't pass.
 * A probe that couldn't run ('unknown': no `unshare`, or a timeout) counts as not passing: AppRun's own
 * probe exits 127 without `unshare` and injects the flag, so the app is unsandboxed on such a host.
 */
export function namespaceSandboxUnavailable(f: HostFacts): boolean {
  const restricted = f.restrictUserns === '1' && f.appArmorProfile === null
  return restricted || f.usernsProbe !== 'ok'
}

export function evaluateSandbox(f: HostFacts): SandboxDecision {
  if (f.platform !== 'linux' || !f.isPackaged) return { action: 'proceed', reason: 'not a packaged Linux build', unsandboxed: false }

  const optedInByEnv = f.env[ENV_ELECTRON_DISABLE_SANDBOX] !== undefined
  const hasFlag = f.noSandboxSwitch

  if (!hasFlag && !optedInByEnv) return { action: 'proceed', reason: 'sandbox enabled', unsandboxed: false }

  // The sandbox is off (the flag, or Electron's own switch).
  if (optedInByEnv) return { action: 'proceed', reason: `${ENV_ELECTRON_DISABLE_SANDBOX} is set`, unsandboxed: true }
  if (f.markerPresent) return { action: 'proceed', reason: `the "always continue without the sandbox" choice is saved (${f.markerPath})`, unsandboxed: true }
  if (namespaceSandboxUnavailable(f)) return { action: 'prompt' }
  // The namespace sandbox could run here, so the flag was the user's own choice.
  return { action: 'proceed', reason: `${NO_SANDBOX_FLAG} passed on a host that allows the sandbox`, unsandboxed: true }
}

// ---------------------------------------------------------------------------------------------------
// Host facts

export interface FactsIO {
  platform: NodeJS.Platform
  /** `app.isPackaged`. */
  isPackaged: boolean
  /** `app.commandLine.hasSwitch('no-sandbox')`. */
  hasNoSandboxSwitch: boolean
  env: Readonly<Record<string, string | undefined>>
  /** File contents, or null when it can't be read. */
  readFile(path: string): string | null
  exists(path: string): boolean
  /** Run `unshare -Ur true`. */
  probeUnshare(): UsernsProbe
  /** Directory holding the marker file. */
  userDataDir: string
}

export function parseAppArmorProfile(raw: string | null): string | null {
  const v = raw?.trim().replace(/\0/g, '')
  if (!v) return null
  // "profile-name (enforce)", or "unconfined"
  const name = v.replace(/\s*\((enforce|complain|kill|unconfined|prompt)\)\s*$/, '')
  return name === 'unconfined' || name === '' ? null : name
}

export function gatherHostFacts(io: FactsIO): HostFacts {
  const isLinux = io.platform === 'linux'
  const restrictRaw = isLinux ? io.readFile(SYSCTL_RESTRICT_USERNS) : null
  let profileRaw: string | null = null
  if (isLinux) {
    for (const p of APPARMOR_CURRENT_PATHS) {
      profileRaw = io.readFile(p)
      if (profileRaw !== null) break
    }
  }
  const isPackaged = isLinux && io.isPackaged
  const markerPath = `${io.userDataDir}/${MARKER_FILE}`
  return {
    platform: io.platform,
    isPackaged,
    noSandboxSwitch: io.hasNoSandboxSwitch,
    env: io.env,
    restrictUserns: restrictRaw === null ? null : restrictRaw.trim(),
    appArmorProfile: parseAppArmorProfile(profileRaw),
    // Only probe when it can change the decision: the sandbox is off through the switch.
    usernsProbe: isPackaged && io.hasNoSandboxSwitch ? io.probeUnshare() : 'unknown',
    markerPresent: isPackaged && io.exists(markerPath),
    markerPath,
  }
}

// ---------------------------------------------------------------------------------------------------
// Dialog text and outcome

export type DialogChoice = 'quit' | 'this-time' | 'always'

export interface DialogContent {
  title: string
  message: string
  detail: string
  /** Quit first: it is the default and the cancel choice. */
  buttons: [string, string, string]
}

export const README_LINUX_URL = 'https://github.com/tunwinlat/muskeg-hub#linux-appimage-and-the-chromium-sandbox'

export function buildDialogContent(): DialogContent {
  return {
    title: 'Muskeg Hub cannot use its security sandbox',
    message: 'Muskeg Hub cannot use its security sandbox on this computer.',
    detail:
      "This computer doesn't allow the user namespaces that Chromium's sandbox needs (on Ubuntu 23.10 and later, " +
      'AppArmor restricts them by default), so the app was started with the sandbox turned off.\n\n' +
      "Without the sandbox, a malicious web page shown in the app's browser pane could act with your user's rights, " +
      'including access to your files and saved credentials.\n\n' +
      'Recommended: allow the app with an AppArmor profile (see the Linux section of the README), then start it again.\n' +
      `Read more: ${README_LINUX_URL}\n\n` +
      `To continue anyway, choose an option below, or set ${ENV_ELECTRON_DISABLE_SANDBOX}=1 before starting it.`,
    buttons: ['Quit', 'Continue without the sandbox this time', 'Always continue without the sandbox'],
  }
}

export interface PreflightDeps {
  showDialog(content: DialogContent): DialogChoice
  writeMarker(): void
  exit(code: number): void
  log: { info(msg: string): void; warn(msg: string): void }
  stderr(msg: string): void
}

export type PreflightOutcome = 'proceed' | 'proceed-unsandboxed' | 'quit'

/** Run the decision. Startup may carry on only for the 'proceed*' outcomes. */
export function applyDecision(decision: SandboxDecision, env: Readonly<Record<string, string | undefined>>, deps: PreflightDeps): PreflightOutcome {
  if (decision.action === 'proceed') {
    if (decision.unsandboxed) {
      deps.log.warn(`Chromium sandbox is off: ${decision.reason}`)
      return 'proceed-unsandboxed'
    }
    return 'proceed'
  }

  const content = buildDialogContent()
  deps.log.warn('Chromium sandbox is off on a host that blocks it; asking the user.')
  deps.stderr(
    `${content.message} ${content.detail.split('\n\n')[0]}\n` +
      `Set ${ENV_ELECTRON_DISABLE_SANDBOX}=1 to run without it, or allow the app with an AppArmor profile (${README_LINUX_URL}).\n`,
  )

  // Test hook: 'quit' only. It can never select a continue path, so it is not a bypass.
  const choice: DialogChoice = env[ENV_TEST_DIALOG] === 'quit' ? 'quit' : deps.showDialog(content)

  if (choice === 'quit') {
    deps.log.warn('User chose to quit rather than run without the sandbox.')
    deps.exit(1)
    return 'quit'
  }
  if (choice === 'always') deps.writeMarker()
  deps.log.warn(`User chose to run without the sandbox (${choice}).`)
  return 'proceed-unsandboxed'
}
