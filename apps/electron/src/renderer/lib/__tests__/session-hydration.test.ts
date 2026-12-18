import { describe, expect, it } from 'bun:test'
import {
  createSessionHydrationController,
  isReplayableWhenUnknown,
} from '../session-hydration'

interface FakeSession {
  id: string
  name?: string
  parentSessionId?: string
  team?: string
  delegation?: string
}
type FakeEvent = { type: string; sessionId: string; changes?: Partial<FakeSession> }

/** A tiny stand-in for the renderer store: the list a user would see. */
function setup(fetchSession: (id: string) => Promise<FakeSession | null>) {
  const list = new Map<string, FakeSession>()
  const recovered: Array<{ id: string; error: unknown }> = []
  const fetches: string[] = []
  const controller = createSessionHydrationController<FakeSession, FakeEvent>({
    fetchSession: (id) => {
      fetches.push(id)
      return fetchSession(id)
    },
    applySession: (session) => { list.set(session.id, { ...session }) },
    recover: (id, error) => { recovered.push({ id, error }) },
    replay: (event) => {
      // The App handler: known session, so apply the event on top of it
      const row = list.get(event.sessionId)
      if (row) list.set(event.sessionId, { ...row, ...event.changes })
    },
  })
  // What App.tsx does for every session event
  const deliver = (event: FakeEvent) => {
    if (!list.has(event.sessionId)) {
      controller.deferUnknown(event.sessionId, event)
      return
    }
    list.set(event.sessionId, { ...list.get(event.sessionId)!, ...event.changes })
  }
  return { list, recovered, fetches, controller, deliver }
}

const server: FakeSession = {
  id: 'member-1',
  name: 'Security review',
  parentSessionId: 'lead-1',
  team: 'software',
  delegation: 'member',
}

describe('session hydration (#54)', () => {
  it('metadata arriving before the session_created fetch resolves never makes a blank row', async () => {
    let resolveFetch!: (s: FakeSession) => void
    const ctx = setup(() => new Promise((r) => { resolveFetch = r }))

    void ctx.controller.hydrate('member-1') // session_created
    ctx.deliver({ type: 'session_metadata_changed', sessionId: 'member-1', changes: { team: 'software', delegation: 'member' } })

    // While the fetch is pending: no row at all, and no second fetch
    expect(ctx.list.size).toBe(0)
    expect(ctx.fetches).toEqual(['member-1'])

    resolveFetch(server)
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve()
    await new Promise((r) => setTimeout(r, 0))

    expect(ctx.list.get('member-1')).toEqual(server)
    expect(ctx.recovered).toHaveLength(0)
  })

  it('metadata with no session_created in flight fetches the session instead of building a placeholder', async () => {
    const ctx = setup(async () => server)
    ctx.deliver({ type: 'session_metadata_changed', sessionId: 'member-1', changes: { team: 'software', delegation: 'member' } })
    expect(ctx.list.size).toBe(0)
    await new Promise((r) => setTimeout(r, 0))
    expect(ctx.fetches).toEqual(['member-1'])
    expect(ctx.list.get('member-1')).toMatchObject({ name: 'Security review', parentSessionId: 'lead-1', team: 'software' })
  })

  it('a rejected fetch hands over to list recovery and still creates no blank row', async () => {
    const ctx = setup(async () => { throw new Error('socket closed') })
    void ctx.controller.hydrate('member-1')
    ctx.deliver({ type: 'session_metadata_changed', sessionId: 'member-1', changes: { team: 'software', delegation: 'member' } })
    await new Promise((r) => setTimeout(r, 0))

    expect(ctx.list.size).toBe(0)
    expect(ctx.recovered).toHaveLength(1)
    expect(ctx.recovered[0]!.id).toBe('member-1')
    expect((ctx.recovered[0]!.error as Error).message).toBe('socket closed')
    expect(ctx.controller.isHydrating('member-1')).toBe(false)
  })

  it('after a rejected fetch, the recovered list entry is correct and later events apply to it', async () => {
    let fail = true
    const ctx = setup(async () => { if (fail) throw new Error('boom'); return server })
    ctx.deliver({ type: 'session_metadata_changed', sessionId: 'member-1', changes: { team: 'software' } })
    await new Promise((r) => setTimeout(r, 0))
    expect(ctx.list.size).toBe(0)
    // The refresh recover() triggers puts the real row in the list:
    ctx.list.set('member-1', { ...server })
    ctx.deliver({ type: 'name_changed', sessionId: 'member-1', changes: { name: 'Renamed' } })
    expect(ctx.list.get('member-1')).toMatchObject({ name: 'Renamed', parentSessionId: 'lead-1', team: 'software' })
    fail = false
  })

  it('an empty fetch (session gone) triggers recovery with no error and no row', async () => {
    const ctx = setup(async () => null)
    ctx.deliver({ type: 'complete', sessionId: 'gone-1' })
    await new Promise((r) => setTimeout(r, 0))
    expect(ctx.list.size).toBe(0)
    expect(ctx.recovered).toEqual([{ id: 'gone-1', error: null }])
  })

  it('dedupes concurrent events for one id into one fetch, and replays state events in order', async () => {
    let resolveFetch!: (s: FakeSession) => void
    const ctx = setup(() => new Promise((r) => { resolveFetch = r }))
    ctx.deliver({ type: 'name_changed', sessionId: 'member-1', changes: { name: 'First' } })
    ctx.deliver({ type: 'name_changed', sessionId: 'member-1', changes: { name: 'Second' } })
    ctx.deliver({ type: 'text_delta', sessionId: 'member-1' }) // dropped: the fetched copy is current
    expect(ctx.fetches).toEqual(['member-1'])

    resolveFetch({ ...server, name: 'Stale' })
    await new Promise((r) => setTimeout(r, 0))
    expect(ctx.list.get('member-1')!.name).toBe('Second')
  })

  it('does not replay streaming or completion events on top of a fetched session', async () => {
    const replayed: string[] = []
    const controller = createSessionHydrationController<FakeSession, FakeEvent>({
      fetchSession: async () => server,
      applySession: () => {},
      recover: () => {},
      replay: (e) => { replayed.push(e.type) },
    })
    controller.deferUnknown('member-1', { type: 'text_delta', sessionId: 'member-1' })
    controller.deferUnknown('member-1', { type: 'complete', sessionId: 'member-1' })
    controller.deferUnknown('member-1', { type: 'labels_changed', sessionId: 'member-1' })
    await new Promise((r) => setTimeout(r, 0))
    expect(replayed).toEqual(['labels_changed'])
  })

  it('classifies which events are state-only', () => {
    for (const t of ['session_metadata_changed', 'name_changed', 'labels_changed', 'session_status_changed', 'session_flagged', 'session_unflagged', 'title_generated']) {
      expect(isReplayableWhenUnknown(t)).toBe(true)
    }
    for (const t of ['complete', 'error', 'text_delta', 'text_complete', 'interrupted', 'async_operation']) {
      expect(isReplayableWhenUnknown(t)).toBe(false)
    }
  })

  it('allows a new fetch after the previous one settled', async () => {
    const ctx = setup(async () => server)
    await ctx.controller.hydrate('member-1')
    await ctx.controller.hydrate('member-1')
    expect(ctx.fetches).toHaveLength(2)
  })
})
