import { describe, expect, it } from 'bun:test'
import { PERMISSION_MODE_ORDER, clampPermissionMode, resolveDelegationPermissionMode, type PermissionMode } from '@craft-agent/shared/agent'
import { minMode, resolveWorkerMode } from './workers-runtime'

/**
 * R2: a worker's mode is clamp(min(worker, requested?), min(teamMax, memberLive)). It never uses
 * resolveDelegationPermissionMode, whose Ask-mode escalation must not apply to workers.
 */
describe('worker mode chain (R2)', () => {
  const modes = PERMISSION_MODE_ORDER as PermissionMode[]

  it('never exceeds the member for all 16 worker × member pairs, at any team cap', () => {
    for (const teamMax of modes) {
      for (const worker of modes) {
        for (const memberLive of modes) {
          const mode = resolveWorkerMode({ worker, teamMax, memberLive })
          expect(modes.indexOf(mode)).toBeLessThanOrEqual(modes.indexOf(memberLive))
          expect(modes.indexOf(mode)).toBeLessThanOrEqual(modes.indexOf(teamMax))
          expect(modes.indexOf(mode)).toBeLessThanOrEqual(modes.indexOf(worker))
          expect(mode).toBe(minMode(minMode(worker, teamMax), memberLive))
        }
      }
    }
  })

  it('a request can only lower the worker, never raise it', () => {
    expect(resolveWorkerMode({ worker: 'guarded', requested: 'safe', teamMax: 'allow-all', memberLive: 'allow-all' })).toBe('safe')
    expect(resolveWorkerMode({ worker: 'ask', requested: 'allow-all', teamMax: 'allow-all', memberLive: 'allow-all' })).toBe('ask')
  })

  it('an Ask-mode member cannot escalate a worker, even when the worker file and the request say allow-all', () => {
    expect(resolveWorkerMode({ worker: 'allow-all', requested: 'allow-all', teamMax: 'allow-all', memberLive: 'ask' })).toBe('ask')
    // ...which is exactly what resolveDelegationPermissionMode would have allowed (the exception workers must not use)
    expect(resolveDelegationPermissionMode('ask', 'allow-all').mode).toBe('allow-all')
  })

  it('the team cap (default guarded) holds even for an Execute member', () => {
    expect(resolveWorkerMode({ worker: 'allow-all', teamMax: 'guarded', memberLive: 'allow-all' })).toBe('guarded')
    expect(resolveWorkerMode({ worker: 'allow-all', teamMax: 'allow-all', memberLive: 'allow-all' })).toBe('allow-all')
  })

  it('clampPermissionMode is the primitive: unknown request falls back to the ceiling', () => {
    expect(clampPermissionMode(undefined, 'ask')).toBe('ask')
  })
})
