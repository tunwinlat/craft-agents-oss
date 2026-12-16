import { describe, expect, it } from 'bun:test'
import {
  APPARMOR_CURRENT_PATHS,
  ENV_ELECTRON_DISABLE_SANDBOX,
  ENV_SANDBOX_ACK,
  ENV_TEST_DIALOG,
  MARKER_FILE,
  NO_SANDBOX_FLAG,
  SYSCTL_RESTRICT_USERNS,
  applyDecision,
  buildDialogContent,
  evaluateSandbox,
  gatherHostFacts,
  namespaceSandboxUnavailable,
  parseAppArmorProfile,
  type DialogChoice,
  type FactsIO,
  type HostFacts,
  type PreflightDeps,
} from '../linux-sandbox'

const facts = (over: Partial<HostFacts> = {}): HostFacts => ({
  platform: 'linux',
  isAppImage: true,
  args: [],
  env: {},
  restrictUserns: '0',
  appArmorProfile: null,
  usernsProbe: 'unknown',
  markerPresent: false,
  ...over,
})

describe('evaluateSandbox', () => {
  it('does nothing off Linux or outside an AppImage', () => {
    expect(evaluateSandbox(facts({ platform: 'win32', restrictUserns: '1' })).action).toBe('proceed')
    expect(evaluateSandbox(facts({ platform: 'darwin', args: [NO_SANDBOX_FLAG] })).action).toBe('proceed')
    // deb/tar/dev builds have no APPIMAGE; they are not ours to police
    const r = evaluateSandbox(facts({ isAppImage: false, restrictUserns: '1', args: [NO_SANDBOX_FLAG] }))
    expect(r).toMatchObject({ action: 'proceed', unsandboxed: false })
  })

  it('unrestricted host, no flag: proceeds sandboxed', () => {
    expect(evaluateSandbox(facts())).toMatchObject({ action: 'proceed', unsandboxed: false })
    // sysctl absent (Debian, Fedora, Arch, older Ubuntu)
    expect(evaluateSandbox(facts({ restrictUserns: null }))).toMatchObject({ action: 'proceed', unsandboxed: false })
  })

  it('restricted host WITHOUT the flag and no profile: prompts (the stock AppRun probe passed, Chromium will fail)', () => {
    expect(evaluateSandbox(facts({ restrictUserns: '1' }))).toEqual({ action: 'prompt', cause: 'restricted-host-flagless' })
  })

  it('restricted host without the flag but under an AppArmor profile that allows it: proceeds sandboxed', () => {
    expect(evaluateSandbox(facts({ restrictUserns: '1', appArmorProfile: 'muskeg-hub' }))).toMatchObject({
      action: 'proceed',
      unsandboxed: false,
    })
  })

  it('restricted host without the flag: ELECTRON_DISABLE_SANDBOX proceeds (Electron honours it natively)', () => {
    const r = evaluateSandbox(facts({ restrictUserns: '1', env: { [ENV_ELECTRON_DISABLE_SANDBOX]: '1' } }))
    expect(r).toMatchObject({ action: 'proceed', unsandboxed: true })
  })

  it('restricted host without the flag: marker or acknowledgement relaunches with the flag', () => {
    expect(evaluateSandbox(facts({ restrictUserns: '1', markerPresent: true })).action).toBe('relaunch-without-sandbox')
    expect(evaluateSandbox(facts({ restrictUserns: '1', env: { [ENV_SANDBOX_ACK]: '1' } })).action).toBe('relaunch-without-sandbox')
  })

  it('flag on a host where the sandbox cannot run (AppRun injected it): prompts', () => {
    expect(evaluateSandbox(facts({ args: [NO_SANDBOX_FLAG], restrictUserns: '1' }))).toEqual({
      action: 'prompt',
      cause: 'flag-on-restricted-host',
    })
    // userns disabled outright (probe fails), no AppArmor sysctl
    expect(evaluateSandbox(facts({ args: [NO_SANDBOX_FLAG], restrictUserns: null, usernsProbe: 'fail' }))).toEqual({
      action: 'prompt',
      cause: 'flag-on-restricted-host',
    })
  })

  it('flag + opt-in (env, marker, acknowledgement): proceeds, unsandboxed, no prompt, no loop', () => {
    for (const over of [
      { env: { [ENV_ELECTRON_DISABLE_SANDBOX]: '1' } },
      { markerPresent: true },
      { env: { [ENV_SANDBOX_ACK]: '1' } },
    ]) {
      expect(evaluateSandbox(facts({ args: [NO_SANDBOX_FLAG], restrictUserns: '1', ...over }))).toMatchObject({
        action: 'proceed',
        unsandboxed: true,
      })
    }
  })

  it('flag on a host that allows the sandbox: the user chose it; proceeds without a prompt', () => {
    expect(evaluateSandbox(facts({ args: [NO_SANDBOX_FLAG], restrictUserns: '0', usernsProbe: 'ok' }))).toMatchObject({
      action: 'proceed',
      unsandboxed: true,
    })
    // restricted by sysctl but confined by a profile that allows userns
    expect(
      evaluateSandbox(facts({ args: [NO_SANDBOX_FLAG], restrictUserns: '1', appArmorProfile: 'muskeg-hub', usernsProbe: 'ok' })),
    ).toMatchObject({ action: 'proceed', unsandboxed: true })
  })

  it('only the exact opt-ins count: an acknowledgement of "0" does not', () => {
    expect(evaluateSandbox(facts({ restrictUserns: '1', env: { [ENV_SANDBOX_ACK]: '0' } })).action).toBe('prompt')
  })

  it('namespaceSandboxUnavailable', () => {
    expect(namespaceSandboxUnavailable(facts({ restrictUserns: '1' }))).toBe(true)
    expect(namespaceSandboxUnavailable(facts({ restrictUserns: '1', appArmorProfile: 'x' }))).toBe(false)
    expect(namespaceSandboxUnavailable(facts({ usernsProbe: 'fail' }))).toBe(true)
    expect(namespaceSandboxUnavailable(facts({ usernsProbe: 'unknown' }))).toBe(false)
    expect(namespaceSandboxUnavailable(facts({ restrictUserns: '0' }))).toBe(false)
  })
})

describe('parseAppArmorProfile', () => {
  it('maps unconfined and unreadable values to null', () => {
    expect(parseAppArmorProfile(null)).toBeNull()
    expect(parseAppArmorProfile('')).toBeNull()
    expect(parseAppArmorProfile('unconfined\n')).toBeNull()
    expect(parseAppArmorProfile('unconfined (enforce)')).toBeNull()
  })
  it('returns the profile name without the mode', () => {
    expect(parseAppArmorProfile('muskeg-hub (enforce)\n')).toBe('muskeg-hub')
    expect(parseAppArmorProfile('/tmp/.mount_x/muskeg-hub (complain)')).toBe('/tmp/.mount_x/muskeg-hub')
    expect(parseAppArmorProfile('snap.foo.bar')).toBe('snap.foo.bar')
  })
})

describe('gatherHostFacts', () => {
  const io = (over: Partial<FactsIO> & { files?: Record<string, string> } = {}): FactsIO & { probes: number } => {
    const files = over.files ?? {}
    const state = { probes: 0 }
    return {
      platform: 'linux',
      args: [],
      env: { APPIMAGE: '/home/u/Muskeg-Hub-x86_64.AppImage' },
      readFile: (p) => (p in files ? files[p]! : null),
      exists: (p) => p in files,
      probeUnshare: () => {
        state.probes++
        return 'fail'
      },
      userDataDir: '/home/u/.config/Muskeg Hub',
      ...over,
      get probes() {
        return state.probes
      },
    }
  }

  it('reads the sysctl and the AppArmor profile, preferring the apparmor attr path', () => {
    const f = gatherHostFacts(
      io({ files: { [SYSCTL_RESTRICT_USERNS]: '1\n', [APPARMOR_CURRENT_PATHS[0]]: 'muskeg-hub (enforce)\n' } }),
    )
    expect(f).toMatchObject({ isAppImage: true, restrictUserns: '1', appArmorProfile: 'muskeg-hub', markerPresent: false })
  })

  it('falls back to /proc/self/attr/current', () => {
    const f = gatherHostFacts(io({ files: { [APPARMOR_CURRENT_PATHS[1]]: 'unconfined\n' } }))
    expect(f.appArmorProfile).toBeNull()
    expect(f.restrictUserns).toBeNull()
  })

  it('finds the marker in the user data directory', () => {
    const f = gatherHostFacts(io({ files: { [`/home/u/.config/Muskeg Hub/${MARKER_FILE}`]: '1' } }))
    expect(f.markerPresent).toBe(true)
  })

  it('probes unshare only when the flag is present', () => {
    const none = io()
    expect(gatherHostFacts(none).usernsProbe).toBe('unknown')
    expect(none.probes).toBe(0)
    const flagged = io({ args: [NO_SANDBOX_FLAG] })
    expect(gatherHostFacts(flagged).usernsProbe).toBe('fail')
    expect(flagged.probes).toBe(1)
  })

  it('is inert off Linux and without APPIMAGE', () => {
    const win = gatherHostFacts(io({ platform: 'win32', files: { [SYSCTL_RESTRICT_USERNS]: '1' } }))
    expect(win).toMatchObject({ isAppImage: false, restrictUserns: null })
    const dev = gatherHostFacts(io({ env: {} }))
    expect(dev.isAppImage).toBe(false)
    expect(evaluateSandbox(dev).action).toBe('proceed')
  })
})

describe('applyDecision', () => {
  const run = (over: Partial<HostFacts>, choice: DialogChoice = 'quit') => {
    const calls = { dialog: 0, marker: 0, relaunch: [] as string[][], env: {} as Record<string, string>, exit: [] as number[], stderr: '' }
    const f = facts(over)
    const deps: PreflightDeps = {
      showDialog: () => {
        calls.dialog++
        return choice
      },
      writeMarker: () => void calls.marker++,
      relaunch: (a) => void calls.relaunch.push(a),
      setEnv: (k, v) => void (calls.env[k] = v),
      exit: (c) => void calls.exit.push(c),
      log: { info: () => {}, warn: () => {} },
      stderr: (m) => void (calls.stderr += m),
    }
    const outcome = applyDecision(evaluateSandbox(f), f, deps)
    return { outcome, calls }
  }

  it('proceeds without a dialog where nothing is wrong', () => {
    const { outcome, calls } = run({})
    expect(outcome).toBe('proceed')
    expect(calls.dialog).toBe(0)
    expect(calls.exit).toEqual([])
  })

  it('restricted + flagless + Quit: exits 1, never relaunches, tells stderr', () => {
    const { outcome, calls } = run({ restrictUserns: '1' }, 'quit')
    expect(outcome).toBe('quit')
    expect(calls).toMatchObject({ dialog: 1, marker: 0, relaunch: [], exit: [1] })
    expect(calls.stderr).toContain(ENV_ELECTRON_DISABLE_SANDBOX)
  })

  it('restricted + flagless + "this time": acknowledges, relaunches with the flag, exits 0, no marker', () => {
    const { outcome, calls } = run({ restrictUserns: '1', args: ['muskeghub://x'] }, 'this-time')
    expect(outcome).toBe('relaunching')
    expect(calls.relaunch).toEqual([['muskeghub://x', NO_SANDBOX_FLAG]])
    expect(calls.env[ENV_SANDBOX_ACK]).toBe('1')
    expect(calls).toMatchObject({ marker: 0, exit: [0] })
  })

  it('restricted + flagless + "always": writes the marker, relaunches with the flag', () => {
    const { outcome, calls } = run({ restrictUserns: '1' }, 'always')
    expect(outcome).toBe('relaunching')
    expect(calls).toMatchObject({ marker: 1, exit: [0] })
    expect(calls.relaunch).toEqual([[NO_SANDBOX_FLAG]])
  })

  it('restricted + flagless + marker: relaunches with the flag, no dialog', () => {
    const { outcome, calls } = run({ restrictUserns: '1', markerPresent: true })
    expect(outcome).toBe('relaunching')
    expect(calls.dialog).toBe(0)
    expect(calls.relaunch).toEqual([[NO_SANDBOX_FLAG]])
  })

  it('the relaunched process (flag + acknowledgement) asks nothing: no loop', () => {
    const { outcome, calls } = run({ restrictUserns: '1', args: [NO_SANDBOX_FLAG], env: { [ENV_SANDBOX_ACK]: '1' } })
    expect(outcome).toBe('proceed-unsandboxed')
    expect(calls).toMatchObject({ dialog: 0, exit: [], relaunch: [] })
  })

  it('a flag already on a restricted host is never relaunched (no loop)', () => {
    const { calls } = run({ restrictUserns: '1', args: ['--foo', NO_SANDBOX_FLAG] }, 'this-time')
    expect(calls.relaunch).toEqual([])
  })

  it('flag injected on a restricted host: Quit exits 1; "this time" carries on; "always" writes the marker', () => {
    const quit = run({ restrictUserns: '1', args: [NO_SANDBOX_FLAG] }, 'quit')
    expect(quit.outcome).toBe('quit')
    expect(quit.calls.exit).toEqual([1])
    const once = run({ restrictUserns: '1', args: [NO_SANDBOX_FLAG] }, 'this-time')
    expect(once.outcome).toBe('proceed-unsandboxed')
    expect(once.calls).toMatchObject({ marker: 0, relaunch: [], exit: [] })
    const always = run({ restrictUserns: '1', args: [NO_SANDBOX_FLAG] }, 'always')
    expect(always.outcome).toBe('proceed-unsandboxed')
    expect(always.calls).toMatchObject({ marker: 1, relaunch: [], exit: [] })
  })

  describe(`${ENV_TEST_DIALOG} (test hook)`, () => {
    it('quit: skips the dialog and quits', () => {
      for (const over of [{ restrictUserns: '1' }, { restrictUserns: '1', args: [NO_SANDBOX_FLAG] }]) {
        const { outcome, calls } = run({ ...over, env: { [ENV_TEST_DIALOG]: 'quit' } }, 'always')
        expect(outcome).toBe('quit')
        expect(calls).toMatchObject({ dialog: 0, marker: 0, relaunch: [], exit: [1] })
      }
    })

    it('any other value is ignored: the real dialog runs, and the hook never opts in', () => {
      for (const v of ['always', 'this-time', 'continue', '1', 'true']) {
        const { outcome, calls } = run({ restrictUserns: '1', env: { [ENV_TEST_DIALOG]: v } }, 'quit')
        expect(outcome).toBe('quit')
        expect(calls.dialog).toBe(1)
      }
    })

    it('does not make a restricted host proceed on its own', () => {
      const f = facts({ restrictUserns: '1', env: { [ENV_TEST_DIALOG]: 'quit' } })
      expect(evaluateSandbox(f).action).toBe('prompt')
    })
  })
})

describe('buildDialogContent', () => {
  it('offers Quit first (the default) and names the fixes', () => {
    for (const cause of ['flag-on-restricted-host', 'restricted-host-flagless'] as const) {
      const c = buildDialogContent(cause)
      expect(c.buttons[0]).toBe('Quit')
      expect(c.buttons).toHaveLength(3)
      expect(c.detail).toContain('AppArmor')
      expect(c.detail).toContain(ENV_ELECTRON_DISABLE_SANDBOX)
    }
    expect(buildDialogContent('restricted-host-flagless').buttons[1]).toMatch(/Restart/)
    expect(buildDialogContent('flag-on-restricted-host').buttons[1]).toMatch(/Continue/)
  })
})
