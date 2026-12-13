import { describe, expect, it } from 'bun:test'
import type { PermissionRequest } from '../../../shared/types'
import {
  applyPendingPermissionsSnapshot,
  createPendingPermissionsJournal,
  withPermissionRequest,
  withoutPermissionRequest,
} from '../pending-permissions'
import { processEvent } from '../../event-processor'

const prompt = (requestId: string, sessionId = 's1') => ({ requestId, sessionId, toolName: 'Bash', description: requestId }) as PermissionRequest
const ids = (pending: Map<string, PermissionRequest[]>) =>
  Object.fromEntries([...pending].map(([sessionId, queue]) => [sessionId, queue.map(r => r.requestId)]))

describe('withoutPermissionRequest', () => {
  it('drops the answered prompt by id, wherever it is in the queue', () => {
    const pending = new Map([['s1', [prompt('a'), prompt('b'), prompt('c')]]])
    const next = withoutPermissionRequest(pending, 's1', 'b')
    expect(next.get('s1')!.map(r => r.requestId)).toEqual(['a', 'c'])
    expect(pending.get('s1')).toHaveLength(3)
  })

  it('removes the session entry with its last prompt', () => {
    const next = withoutPermissionRequest(new Map([['s1', [prompt('a')]]]), 's1', 'a')
    expect(next.has('s1')).toBe(false)
  })

  it('returns the same map when the prompt is already gone (local answer and event in either order)', () => {
    const pending = new Map([['s1', [prompt('a')]]])
    expect(withoutPermissionRequest(pending, 's1', 'zzz')).toBe(pending)
    expect(withoutPermissionRequest(pending, 's2', 'a')).toBe(pending)
  })
})

describe('permission_resolved event', () => {
  it('becomes an effect that names the answered prompt', () => {
    const state = { session: { id: 's1' }, streaming: null } as never
    const result = processEvent(state, { type: 'permission_resolved', sessionId: 's1', requestId: 'a', allowed: true })
    expect(result.effects).toEqual([{ type: 'permission_resolved', requestId: 'a' }])
  })
})

describe('withPermissionRequest', () => {
  it('queues a new prompt for its session', () => {
    const next = withPermissionRequest(new Map([['s1', [prompt('a')]]]), 's1', prompt('b'))
    expect(ids(next)).toEqual({ s1: ['a', 'b'] })
  })

  it('does not queue a prompt it already holds twice (an event replayed after a reconnect)', () => {
    const updated = { ...prompt('a'), description: 'with risks' }
    const next = withPermissionRequest(new Map([['s1', [prompt('a'), prompt('b')]]]), 's1', updated)
    expect(ids(next)).toEqual({ s1: ['a', 'b'] })
    expect(next.get('s1')![0]!.description).toBe('with risks')
  })
})

describe('applyPendingPermissionsSnapshot (#23)', () => {
  it('shows prompts that were pending before a reload', () => {
    const next = applyPendingPermissionsSnapshot(new Map(), [prompt('a', 's1'), prompt('b', 's2'), prompt('c', 's1')])
    expect(ids(next)).toEqual({ s1: ['a', 'c'], s2: ['b'] })
  })

  it('drops prompts answered while the client was disconnected (the snapshot replaces, not merges)', () => {
    const current = new Map([['s1', [prompt('a'), prompt('gone')]], ['s2', [prompt('gone2', 's2')]]])
    const next = applyPendingPermissionsSnapshot(current, [prompt('a')])
    expect(ids(next)).toEqual({ s1: ['a'] })
  })

  it('clears everything when nothing is pending', () => {
    expect(applyPendingPermissionsSnapshot(new Map([['s1', [prompt('a')]]]), []).size).toBe(0)
  })

  it('holds one entry per requestId (already held, or listed twice)', () => {
    const current = new Map([['s1', [prompt('a')]]])
    const next = applyPendingPermissionsSnapshot(current, [prompt('a'), prompt('b'), prompt('b')])
    expect(ids(next)).toEqual({ s1: ['a', 'b'] })
  })

  it('returns the same map when the snapshot matches what is held', () => {
    const current = new Map([['s1', [prompt('a'), prompt('b')]]])
    expect(applyPendingPermissionsSnapshot(current, [prompt('a'), prompt('b')])).toBe(current)
  })

  it('keeps the order of the prompts already held (the dialog shows the first one)', () => {
    // The server orders by when a prompt was raised, clients by when it was sent (after risk badges)
    const current = new Map([['s1', [prompt('a'), prompt('b')]]])
    const next = applyPendingPermissionsSnapshot(current, [prompt('b'), prompt('a')])
    expect(next).toBe(current)
    expect(ids(next)).toEqual({ s1: ['a', 'b'] })
  })

  it('puts prompts it did not hold after the held ones, and drops answered ones in place', () => {
    const current = new Map([['s1', [prompt('a'), prompt('gone'), prompt('c')]]])
    const next = applyPendingPermissionsSnapshot(current, [prompt('new'), prompt('c'), prompt('a')])
    expect(ids(next)).toEqual({ s1: ['a', 'c', 'new'] })
  })

  it("takes the snapshot's copy of a held prompt when the queues change", () => {
    const current = new Map([['s1', [prompt('a')]]])
    const fresh = { ...prompt('a'), description: 'with risks' }
    const next = applyPendingPermissionsSnapshot(current, [fresh, prompt('b')])
    expect(ids(next)).toEqual({ s1: ['a', 'b'] })
    expect(next.get('s1')![0]).toBe(fresh)
  })

  it('keeps the held map across sessions when only the server order differs', () => {
    const current = new Map([['s1', [prompt('a')]], ['s2', [prompt('b', 's2')]]])
    expect(applyPendingPermissionsSnapshot(current, [prompt('b', 's2'), prompt('a')])).toBe(current)
  })

  it('keeps a prompt asked live during the fetch that the snapshot missed', () => {
    const journal = createPendingPermissionsJournal()
    journal.requestIds.add('late')
    const current = new Map([['s1', [prompt('late')]]])
    const next = applyPendingPermissionsSnapshot(current, [prompt('a')], journal)
    expect(ids(next)).toEqual({ s1: ['late', 'a'] })
  })

  it('does not bring back a prompt answered during the fetch', () => {
    const journal = createPendingPermissionsJournal()
    journal.requestIds.add('a')
    const next = applyPendingPermissionsSnapshot(new Map(), [prompt('a'), prompt('b')], journal)
    expect(ids(next)).toEqual({ s1: ['b'] })
  })

  it('does not bring back the prompts of a session that completed during the fetch', () => {
    const journal = createPendingPermissionsJournal()
    journal.completedSessionIds.add('s1')
    const next = applyPendingPermissionsSnapshot(new Map(), [prompt('a', 's1'), prompt('b', 's2')], journal)
    expect(ids(next)).toEqual({ s2: ['b'] })
  })

  it('skips malformed entries', () => {
    const next = applyPendingPermissionsSnapshot(new Map(), [null as never, { requestId: 'x' } as never, prompt('a')])
    expect(ids(next)).toEqual({ s1: ['a'] })
  })
})
