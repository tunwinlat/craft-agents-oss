import { describe, expect, it } from 'bun:test'
import {
  APPARMOR_CURRENT_PATHS,
  ENV_ELECTRON_DISABLE_SANDBOX,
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
const FLAG = [NO_SANDBOX_FLAG]

describe('evaluateSandbox', () => {
  it('does nothing off Linux or outside an AppImage', () => {
    expect(evaluateSandbox(facts({ platform: 'win32', restrictUserns: '1', args: FLAG })).action).toBe('proceed')
    expect(evaluateSandbox(facts({ platform: 'darwin', args: FLAG })).action).toBe('proceed')
    // deb/tar/dev builds have no APPIMAGE; they are not ours to police
    expect(evaluateSandbox(facts({ isAppImage: false, restrictUserns: '1', args: FLAG }))).toMatchObject({
      action: 'proceed',
      unsandboxed: false,
    })
  })

  it('sandbox on (no flag, no env): proceeds sandboxed, on any host', () => {
    for (const over of [{}, { restrictUserns: null }, { restrictUserns: '1' }, { restrictUserns: '1', appArmorProfile: 'muskeg-hub' }]) {
      expect(evaluateSandbox(facts(over))).toMatchObject({ action: 'proceed', unsandboxed: false })
    }
  })

  it('flag on a restricted host (what the stock AppRun injects on Ubuntu 24.04): prompts', () => {
    expect(evaluateSandbox(facts({ args: FLAG, restrictUserns: '1', usernsProbe: 'fail' }))).toEqual({ action: 'prompt' })
    expect(evaluateSandbox(facts({ args: FLAG, restrictUserns: '1' }))).toEqual({ action: 'prompt' })
  })

  it('flag where user namespaces are disabled outright (probe fails, no AppArmor sysctl): prompts', () => {
    expect(evaluateSandbox(facts({ args: FLAG, restrictUserns: null, usernsProbe: 'fail' }))).toEqual({ action: 'prompt' })
  })

  it('flag + ELECTRON_DISABLE_SANDBOX: proceeds unsandboxed without a prompt', () => {
    const f = facts({ args: FLAG, restrictUserns: '1', usernsProbe: 'fail', env: { [ENV_ELECTRON_DISABLE_SANDBOX]: '1' } })
    expect(evaluateSandbox(f)).toMatchObject({ action: 'proceed', unsandboxed: true })
  })

  it('ELECTRON_DISABLE_SANDBOX without the flag (Electron honoured it natively): proceeds unsandboxed', () => {
    const f = facts({ restrictUserns: '1', env: { [ENV_ELECTRON_DISABLE_SANDBOX]: '1' } })
    expect(evaluateSandbox(f)).toMatchObject({ action: 'proceed', unsandboxed: true })
  })

  it('flag + saved "always" marker: proceeds unsandboxed without a prompt', () => {
    expect(evaluateSandbox(facts({ args: FLAG, restrictUserns: '1', markerPresent: true }))).toMatchObject({
      action: 'proceed',
      unsandboxed: true,
    })
  })

  it('a marker alone does not turn the sandbox off (the flag or the env still has to)', () => {
    expect(evaluateSandbox(facts({ markerPresent: true, restrictUserns: '1' }))).toMatchObject({ action: 'proceed', unsandboxed: false })
  })

  it('flag on a host that allows the sandbox: the user chose it; proceeds without a prompt', () => {
    expect(evaluateSandbox(facts({ args: FLAG, restrictUserns: '0', usernsProbe: 'ok' }))).toMatchObject({ action: 'proceed', unsandboxed: true })
    expect(evaluateSandbox(facts({ args: FLAG, restrictUserns: null, usernsProbe: 'unknown' }))).toMatchObject({ action: 'proceed', unsandboxed: true })
    // restricted by sysctl but confined by a profile that allows userns
    expect(evaluateSandbox(facts({ args: FLAG, restrictUserns: '1', appArmorProfile: 'muskeg-hub', usernsProbe: 'ok' }))).toMatchObject({
      action: 'proceed',
      unsandboxed: true,
    })
  })

  it('any other env opt-in value counts the way Electron counts it: by presence', () => {
    for (const v of ['1', '0', '', 'true']) {
      const f = facts({ args: FLAG, restrictUserns: '1', env: { [ENV_ELECTRON_DISABLE_SANDBOX]: v } })
      expect(evaluateSandbox(f).action).toBe('proceed')
    }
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
    const f = gatherHostFacts(io({ files: { [SYSCTL_RESTRICT_USERNS]: '1\n', [APPARMOR_CURRENT_PATHS[0]]: 'muskeg-hub (enforce)\n' } }))
    expect(f).toMatchObject({ isAppImage: true, restrictUserns: '1', appArmorProfile: 'muskeg-hub', markerPresent: false })
  })

  it('falls back to /proc/self/attr/current; absent sysctl is null', () => {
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
    const flagged = io({ args: FLAG })
    expect(gatherHostFacts(flagged).usernsProbe).toBe('fail')
    expect(flagged.probes).toBe(1)
  })

  it('is inert off Linux and without APPIMAGE', () => {
    const win = gatherHostFacts(io({ platform: 'win32', files: { [SYSCTL_RESTRICT_USERNS]: '1' } }))
    expect(win).toMatchObject({ isAppImage: false, restrictUserns: null })
    const dev = gatherHostFacts(io({ env: {}, args: FLAG }))
    expect(dev.isAppImage).toBe(false)
    expect(dev.usernsProbe).toBe('unknown')
    expect(evaluateSandbox(dev).action).toBe('proceed')
  })
})

describe('applyDecision', () => {
  const run = (over: Partial<HostFacts>, choice: DialogChoice = 'quit') => {
    const calls = { dialog: 0, marker: 0, exit: [] as number[], stderr: '' }
    const f = facts(over)
    const deps: PreflightDeps = {
      showDialog: () => {
        calls.dialog++
        return choice
      },
      writeMarker: () => void calls.marker++,
      exit: (c) => void calls.exit.push(c),
      log: { info: () => {}, warn: () => {} },
      stderr: (m) => void (calls.stderr += m),
    }
    const outcome = applyDecision(evaluateSandbox(f), f.env, deps)
    return { outcome, calls }
  }
  const restricted = { args: FLAG, restrictUserns: '1', usernsProbe: 'fail' as const }

  it('proceeds without a dialog where nothing is wrong', () => {
    const { outcome, calls } = run({})
    expect(outcome).toBe('proceed')
    expect(calls).toMatchObject({ dialog: 0, exit: [], marker: 0 })
  })

  it('restricted host, flag on: Quit exits 1, writes nothing, tells stderr how to fix it', () => {
    const { outcome, calls } = run(restricted, 'quit')
    expect(outcome).toBe('quit')
    expect(calls).toMatchObject({ dialog: 1, marker: 0, exit: [1] })
    expect(calls.stderr).toContain(ENV_ELECTRON_DISABLE_SANDBOX)
    expect(calls.stderr).toContain('AppArmor')
  })

  it('"this time" carries on, saves nothing', () => {
    const { outcome, calls } = run(restricted, 'this-time')
    expect(outcome).toBe('proceed-unsandboxed')
    expect(calls).toMatchObject({ marker: 0, exit: [] })
  })

  it('"always" saves the marker and carries on; the next start asks nothing', () => {
    const first = run(restricted, 'always')
    expect(first.outcome).toBe('proceed-unsandboxed')
    expect(first.calls).toMatchObject({ marker: 1, exit: [] })
    const next = run({ ...restricted, markerPresent: true }, 'quit')
    expect(next.outcome).toBe('proceed-unsandboxed')
    expect(next.calls).toMatchObject({ dialog: 0, exit: [] })
  })

  it('an explicit opt-in never shows a dialog', () => {
    const { outcome, calls } = run({ ...restricted, env: { [ENV_ELECTRON_DISABLE_SANDBOX]: '1' } }, 'quit')
    expect(outcome).toBe('proceed-unsandboxed')
    expect(calls.dialog).toBe(0)
  })

  describe(`${ENV_TEST_DIALOG} (test hook)`, () => {
    it('quit: skips the dialog and quits, whatever the dialog would have said', () => {
      const { outcome, calls } = run({ ...restricted, env: { [ENV_TEST_DIALOG]: 'quit' } }, 'always')
      expect(outcome).toBe('quit')
      expect(calls).toMatchObject({ dialog: 0, marker: 0, exit: [1] })
    })

    it('any other value is ignored: the real dialog runs, and the hook never opts in', () => {
      for (const v of ['always', 'this-time', 'continue', '1', 'true', 'QUIT']) {
        const { outcome, calls } = run({ ...restricted, env: { [ENV_TEST_DIALOG]: v } }, 'quit')
        expect(outcome).toBe('quit')
        expect(calls.dialog).toBe(1)
      }
    })

    it('does not make a restricted host proceed on its own', () => {
      const f = facts({ ...restricted, env: { [ENV_TEST_DIALOG]: 'quit' } })
      expect(evaluateSandbox(f).action).toBe('prompt')
    })

    it('has no effect where there is nothing to ask', () => {
      const { outcome, calls } = run({ env: { [ENV_TEST_DIALOG]: 'quit' } })
      expect(outcome).toBe('proceed')
      expect(calls.exit).toEqual([])
    })
  })
})

describe('buildDialogContent', () => {
  it('offers Quit first (the default) and names the fixes', () => {
    const c = buildDialogContent()
    expect(c.buttons[0]).toBe('Quit')
    expect(c.buttons).toHaveLength(3)
    expect(c.detail).toContain('AppArmor')
    expect(c.detail).toContain(ENV_ELECTRON_DISABLE_SANDBOX)
  })
})
