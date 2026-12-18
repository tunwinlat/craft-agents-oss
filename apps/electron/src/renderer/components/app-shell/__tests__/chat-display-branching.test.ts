import { describe, expect, it } from 'bun:test'
import { resolveBranchNewPanelOption, canBranchSession } from '../branching'

describe('ChatDisplay branching navigation option', () => {
  it('defaults to opening in new panel when options are missing', () => {
    expect(resolveBranchNewPanelOption(undefined)).toBe(true)
  })

  it('respects explicit newPanel=false', () => {
    expect(resolveBranchNewPanelOption({ newPanel: false })).toBe(false)
  })

  it('respects explicit newPanel=true', () => {
    expect(resolveBranchNewPanelOption({ newPanel: true })).toBe(true)
  })
})

describe('canBranchSession', () => {
  const orchestration = { mode: 'orchestration' as const, orchestratorSessionId: 'orch-1' }
  const standard = { mode: 'standard' as const, orchestratorSessionId: 'main-1' }

  it('hides Branch for the orchestrator of an orchestration project', () => {
    expect(canBranchSession({ id: 'orch-1', supportsBranching: true }, [orchestration])).toBe(false)
  })

  it('keeps Branch for a normal session', () => {
    expect(canBranchSession({ id: 's-1', supportsBranching: true }, [orchestration, standard])).toBe(true)
  })

  it('keeps Branch for the main session of a standard-mode project', () => {
    expect(canBranchSession({ id: 'main-1', supportsBranching: true }, [standard])).toBe(true)
  })

  it('keeps Branch for delegated team sessions of an orchestration project', () => {
    expect(canBranchSession({ id: 'member-1', supportsBranching: true }, [orchestration])).toBe(true)
  })

  it('treats a project without a mode as standard', () => {
    expect(canBranchSession({ id: 'orch-1', supportsBranching: true }, [{ orchestratorSessionId: 'orch-1' }])).toBe(true)
  })

  it('still requires backend support', () => {
    expect(canBranchSession({ id: 's-1', supportsBranching: false }, [])).toBe(false)
    expect(canBranchSession({ id: 's-1' }, [])).toBe(false)
    expect(canBranchSession(null, [])).toBe(false)
  })

  it('hides Branch before the DTO refreshes (supportsBranching still true after a mode switch)', () => {
    expect(canBranchSession({ id: 'orch-1', supportsBranching: true }, [orchestration])).toBe(false)
  })
})
