/**
 * Linux AppImage sandbox preflight (#89).
 *
 * The AppImage no longer ships `--no-sandbox` in its desktop entry, so Chromium's namespace sandbox
 * runs wherever the host allows it. Where it can't run (Ubuntu 23.10+ restricts unprivileged user
 * namespaces through AppArmor; some hosts disable them outright), electron-builder's stock AppRun adds
 * `--no-sandbox` by itself when `unshare -Ur true` fails, and Chromium may also fail later when that
 * probe passes (the restriction strips capabilities inside the namespace instead of refusing it).
 *
 * This runs in the main process once Electron is ready, before any window exists. It can't prevent the
 * FATAL of a sandbox-less start (that aborts before any JS runs, see docs/releasing.md), but it can stop
 * the app from carrying on unsandboxed without the user knowing:
 *
 *   - the sandbox is off (`--no-sandbox` present) on a host where it can't work, and the user has not
 *     opted in: ask. Quit is the default.
 *   - the sandbox is on, but the host is restricted and the process is not under an AppArmor profile that
 *     allows user namespaces (Chromium's helpers then fail with "GPU process isn't usable"): ask.
 *
 * Opt-in, in order: `ELECTRON_DISABLE_SANDBOX` (Electron's own switch; honoured by the binary before any
 * JS, and kept by an in-app update's relaunch because electron-updater passes `process.env` on), the
 * "always" marker file in the user data directory, or "this time" (`MUSKEG_SANDBOX_ACK`, set by the
 * relaunch the dialog triggers). A launcher's `--no-sandbox` is NOT an opt-in on a restricted host: the
 * stock AppRun injects the same flag, so the two can't be told apart.
 *
 * Pure decision logic plus injected I/O, so it is unit-tested without Electron (linux-sandbox.test.ts).
 */

export const NO_SANDBOX_FLAG = '--no-sandbox'
/** Electron's own switch, read natively before JS runs. Documented in the README. */
export const ENV_ELECTRON_DISABLE_SANDBOX = 'ELECTRON_DISABLE_SANDBOX'
/** Set by the "this time" relaunch so the new process doesn't ask again. Internal. */
export const ENV_SANDBOX_ACK = 'MUSKEG_SANDBOX_ACK'
/**
 * Test-only. The single accepted value is `quit`: the dialog is skipped and Quit is chosen, so a headless
 * CI run can see the "can't start sandboxed" outcome. It can never select a continue path.
 */
export const ENV_TEST_DIALOG = 'MUSKEG_TEST_SANDBOX_DIALOG'
/** Name of the "always continue without the sandbox" marker inside the user data directory. */
export const MARKER_FILE = 'allow-no-sandbox'

export const SYSCTL_RESTRICT_USERNS = '/proc/sys/kernel/apparmor_restrict_unprivileged_userns'
export const APPARMOR_CURRENT_PATHS = ['/proc/self/attr/apparmor/current', '/proc/self/attr/current'] as const

export type UsernsProbe = 'ok' | 'fail' | 'unknown'

export interface HostFacts {
  platform: NodeJS.Platform
  /** Running from a mounted AppImage (`APPIMAGE` set). */
  isAppImage: boolean
  /** `process.argv.slice(1)`. */
  args: readonly string[]
  env: Readonly<Record<string, string | undefined>>
  /** Value of kernel.apparmor_restrict_unprivileged_userns: '1', '0', or null when the sysctl is absent. */
  restrictUserns: string | null
  /** Name of the AppArmor profile this process is confined by; null when unconfined or not applicable. */
  appArmorProfile: string | null
  /** `unshare -Ur true`: the probe electron-builder's AppRun uses. */
  usernsProbe: UsernsProbe
  /** The "always" marker exists. */
  markerPresent: boolean
}

export type PromptCause =
  /** The sandbox is off (`--no-sandbox`) on a host where the namespace sandbox can't run. */
  | 'flag-on-restricted-host'
  /** The sandbox is on, but the host is restricted and the process is unconfined: helpers will fail. */
  | 'restricted-host-flagless'

export type SandboxDecision =
  | { action: 'proceed'; reason: string; unsandboxed: boolean }
  /** Marker present on a restricted host and the flag is missing: restart with it. */
  | { action: 'relaunch-without-sandbox'; reason: string }
  | { action: 'prompt'; cause: PromptCause }

/** True when Chromium's namespace sandbox can't be expected to work on this host. */
export function namespaceSandboxUnavailable(f: HostFacts): boolean {
  const restricted = f.restrictUserns === '1' && f.appArmorProfile === null
  return restricted || f.usernsProbe === 'fail'
}

export function evaluateSandbox(f: HostFacts): SandboxDecision {
  if (f.platform !== 'linux' || !f.isAppImage) return { action: 'proceed', reason: 'not a Linux AppImage', unsandboxed: false }

  const hasFlag = f.args.includes(NO_SANDBOX_FLAG)
  const optedIn =
    f.env[ENV_ELECTRON_DISABLE_SANDBOX] !== undefined || f.env[ENV_SANDBOX_ACK] === '1' || f.markerPresent

  if (hasFlag) {
    if (optedIn) return { action: 'proceed', reason: 'sandbox disabled by an explicit opt-in', unsandboxed: true }
    if (namespaceSandboxUnavailable(f)) return { action: 'prompt', cause: 'flag-on-restricted-host' }
    // The namespace sandbox could run here, so the flag was the user's own choice.
    return { action: 'proceed', reason: `${NO_SANDBOX_FLAG} passed on a host that allows the sandbox`, unsandboxed: true }
  }

  if (f.env[ENV_ELECTRON_DISABLE_SANDBOX] !== undefined) {
    return { action: 'proceed', reason: `${ENV_ELECTRON_DISABLE_SANDBOX} is set`, unsandboxed: true }
  }
  if (f.restrictUserns === '1' && f.appArmorProfile === null) {
    return f.markerPresent || f.env[ENV_SANDBOX_ACK] === '1'
      ? { action: 'relaunch-without-sandbox', reason: 'opted in, host restricts user namespaces' }
      : { action: 'prompt', cause: 'restricted-host-flagless' }
  }
  return { action: 'proceed', reason: 'sandbox enabled', unsandboxed: false }
}

// ---------------------------------------------------------------------------------------------------
// Host facts

export interface FactsIO {
  platform: NodeJS.Platform
  args: readonly string[]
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
  if (!v || v === 'unconfined') return null
  // "profile-name (enforce)" or "unconfined" (+ optional mode suffix)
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
  const isAppImage = isLinux && !!io.env.APPIMAGE
  return {
    platform: io.platform,
    isAppImage,
    args: io.args,
    env: io.env,
    restrictUserns: restrictRaw === null ? null : restrictRaw.trim(),
    appArmorProfile: parseAppArmorProfile(profileRaw),
    // Only probe when it can change the decision: the sandbox flag is present.
    usernsProbe: isAppImage && io.args.includes(NO_SANDBOX_FLAG) ? io.probeUnshare() : 'unknown',
    markerPresent: isAppImage && io.exists(`${io.userDataDir}/${MARKER_FILE}`),
  }
}

// ---------------------------------------------------------------------------------------------------
// Dialog text and outcome

export const DIALOG_BUTTONS = {
  quit: 0,
  thisTime: 1,
  always: 2,
} as const
export type DialogChoice = 'quit' | 'this-time' | 'always'

export interface DialogContent {
  title: string
  message: string
  detail: string
  buttons: [string, string, string]
}

export const README_LINUX_URL = 'https://github.com/tunwinlat/muskeg-hub#linux-appimage-and-the-chromium-sandbox'

export function buildDialogContent(cause: PromptCause): DialogContent {
  const why =
    cause === 'flag-on-restricted-host'
      ? 'This computer does not allow the Chromium sandbox to start, so the app was started with the sandbox turned off.'
      : 'This computer restricts the user namespaces that Chromium\'s sandbox needs (kernel.apparmor_restrict_unprivileged_userns=1). Without a profile that allows them, the app\'s helper processes fail.'
  const restart = cause === 'restricted-host-flagless' ? 'Restart without the sandbox this time' : 'Continue without the sandbox this time'
  const always = 'Always continue without the sandbox'
  return {
    title: 'Muskeg Hub cannot use its security sandbox',
    message: 'Muskeg Hub cannot use its security sandbox on this computer.',
    detail:
      `${why}\n\n` +
      'Without the sandbox, a malicious web page shown in the app\'s browser pane could act with your user\'s rights, ' +
      'including access to your files and saved credentials.\n\n' +
      'Recommended: allow the app with an AppArmor profile (see the Linux section of the README), then start it again.\n' +
      `Read more: ${README_LINUX_URL}\n\n` +
      'To continue anyway, choose an option below, or set ELECTRON_DISABLE_SANDBOX=1 before starting it.',
    buttons: ['Quit', restart, always],
  }
}

export interface PreflightDeps {
  showDialog(content: DialogContent): DialogChoice
  writeMarker(): void
  /** Relaunch the AppImage with these args (not including the executable). */
  relaunch(args: string[]): void
  setEnv(name: string, value: string): void
  exit(code: number): void
  log: { info(msg: string): void; warn(msg: string): void }
  stderr(msg: string): void
}

export type PreflightOutcome =
  | 'proceed'
  | 'proceed-unsandboxed'
  | 'quit'
  | 'relaunching'

/** Run the decision. Returns what the caller must do: carry on starting only for the 'proceed*' outcomes. */
export function applyDecision(
  decision: SandboxDecision,
  facts: Pick<HostFacts, 'args' | 'env'>,
  deps: PreflightDeps,
): PreflightOutcome {
  if (decision.action === 'proceed') {
    if (decision.unsandboxed) {
      deps.log.warn(`Chromium sandbox is off: ${decision.reason}`)
      return 'proceed-unsandboxed'
    }
    return 'proceed'
  }

  const relaunchArgs = (): string[] => [...facts.args.filter((a) => a !== NO_SANDBOX_FLAG), NO_SANDBOX_FLAG]

  if (decision.action === 'relaunch-without-sandbox') {
    deps.log.warn(`Restarting without the Chromium sandbox: ${decision.reason}`)
    deps.relaunch(relaunchArgs())
    deps.exit(0)
    return 'relaunching'
  }

  const content = buildDialogContent(decision.cause)
  const text = `${content.message} ${content.detail.split('\n\n')[0]}`
  deps.log.warn(`Chromium sandbox unavailable (${decision.cause}); asking the user.`)
  deps.stderr(`${content.title}: ${text}\nSet ${ENV_ELECTRON_DISABLE_SANDBOX}=1 to run without it, or allow the app with an AppArmor profile (${README_LINUX_URL}).\n`)

  // Test hook: 'quit' only. It can never select a continue path, so it is not a bypass.
  const choice: DialogChoice = facts.env[ENV_TEST_DIALOG] === 'quit' ? 'quit' : deps.showDialog(content)

  if (choice === 'quit') {
    deps.log.warn('User chose to quit rather than run without the sandbox.')
    deps.exit(1)
    return 'quit'
  }
  if (choice === 'always') deps.writeMarker()
  deps.log.warn(`User chose to run without the sandbox (${choice}).`)

  if (decision.cause === 'restricted-host-flagless') {
    // The sandbox is on and failing: restart with the flag. The relaunch inherits this process's
    // environment, so "this time" carries an acknowledgement; "always" is covered by the marker.
    if (choice === 'this-time') deps.setEnv(ENV_SANDBOX_ACK, '1')
    deps.relaunch(relaunchArgs())
    deps.exit(0)
    return 'relaunching'
  }
  // The flag is already on this process: carry on. "this time" for the rest of this run needs no relaunch.
  if (choice === 'this-time') deps.setEnv(ENV_SANDBOX_ACK, '1')
  return 'proceed-unsandboxed'
}
