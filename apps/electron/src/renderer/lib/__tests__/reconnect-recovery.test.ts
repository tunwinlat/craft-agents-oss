import { describe, it, expect } from 'bun:test'
import { getSessionsToRefreshAfterStaleReconnect, refreshSessionWithRetry, type SessionRefreshResult } from '../reconnect-recovery'
import type { SessionMeta } from '@/atoms/sessions'

function meta(overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: overrides.id ?? 'session',
    workspaceId: overrides.workspaceId ?? 'workspace',
    isProcessing: overrides.isProcessing ?? false,
    ...overrides,
  }
}

describe('getSessionsToRefreshAfterStaleReconnect', () => {
  it('includes the active session and all processing sessions', () => {
    const metaMap = new Map<string, SessionMeta>([
      ['active', meta({ id: 'active' })],
      ['processing', meta({ id: 'processing', isProcessing: true })],
      ['other', meta({ id: 'other' })],
    ])

    expect(getSessionsToRefreshAfterStaleReconnect(metaMap, 'active')).toEqual([
      'active',
      'processing',
    ])
  })

  it('deduplicates the active session when it is already processing', () => {
    const metaMap = new Map<string, SessionMeta>([
      ['active', meta({ id: 'active', isProcessing: true })],
    ])

    expect(getSessionsToRefreshAfterStaleReconnect(metaMap, 'active')).toEqual(['active'])
  })
})

describe('refreshSessionWithRetry', () => {
  function runner(results: SessionRefreshResult[]) {
    const slept: number[] = []
    let calls = 0
    return {
      slept,
      calls: () => calls,
      run: () => refreshSessionWithRetry(
        async () => results[Math.min(calls++, results.length - 1)],
        { sleep: async (ms) => { slept.push(ms) } },
      ),
    }
  }

  it('returns right away when the first refresh works', async () => {
    const r = runner(['refreshed'])
    expect(await r.run()).toBe('refreshed')
    expect(r.calls()).toBe(1)
    expect(r.slept).toEqual([])
  })

  it('retries after 2 s and 4 s while the refresh fails or keeps stale messages', async () => {
    const r = runner(['failed', 'preserved_stale_messages', 'refreshed'])
    expect(await r.run()).toBe('refreshed')
    expect(r.slept).toEqual([2000, 4000])
  })

  it('gives up after the last delay and reports the last result', async () => {
    const r = runner(['failed'])
    expect(await r.run()).toBe('failed')
    expect(r.calls()).toBe(3)
  })

  it('does not retry a PRIVATE_LOCKED refusal (a stale reconnect lost the unlock)', async () => {
    const r = runner(['private_locked', 'refreshed'])
    expect(await r.run()).toBe('private_locked')
    expect(r.calls()).toBe(1)
    expect(r.slept).toEqual([])
  })

  it('stops retrying when a retry is refused with PRIVATE_LOCKED', async () => {
    const r = runner(['failed', 'private_locked', 'refreshed'])
    expect(await r.run()).toBe('private_locked')
    expect(r.calls()).toBe(2)
    expect(r.slept).toEqual([2000])
  })
})
