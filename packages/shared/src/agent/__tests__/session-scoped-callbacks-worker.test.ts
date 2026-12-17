import { afterEach, describe, expect, it } from 'bun:test'
import {
  getSessionScopedToolCallbacks,
  registerSessionScopedToolCallbacks,
  unregisterSessionScopedToolCallbacks,
  WORKER_CALLBACK_KEYS,
} from '../session-scoped-tool-callback-registry.ts'
import { setSessionRoleResolver } from '../session-role.ts'

/** R7: a worker session resolves only the callbacks of its allowed tools, whichever backend reads them. */
describe('session-scoped callbacks for worker sessions (R7)', () => {
  afterEach(() => {
    setSessionRoleResolver(null)
    unregisterSessionScopedToolCallbacks('s1')
  })

  const everything = {
    queryFn: async () => ({ text: '' }) as never,
    decide: { decide: async () => ({ ok: false, error: { kind: 'x', message: 'x' } }) } as never,
    mcpSources: {} as never,
    onToolProgress: () => {},
    spawnSessionFn: (async () => ({})) as never,
    browserPaneFns: {} as never,
    teamsFns: {} as never,
    workersFns: {} as never,
    sendAgentMessageFn: (async () => ({})) as never,
    activateSourceInSessionFn: (async () => ({ ok: true })) as never,
    createTaskFn: (async () => ({})) as never,
    createProjectFn: (async () => ({})) as never,
    pages: {} as never,
    archiveSessionFn: () => {},
    onPlanSubmitted: () => {},
    onAuthRequest: () => {},
  }

  it('drops every callback outside the allowlist for a worker', () => {
    registerSessionScopedToolCallbacks('s1', everything)
    setSessionRoleResolver(() => 'worker')
    const cb = getSessionScopedToolCallbacks('s1')!
    expect(Object.keys(cb).sort()).toEqual([...WORKER_CALLBACK_KEYS].sort())
    for (const key of ['spawnSessionFn', 'browserPaneFns', 'teamsFns', 'workersFns', 'sendAgentMessageFn', 'activateSourceInSessionFn', 'createTaskFn', 'createProjectFn', 'pages', 'archiveSessionFn', 'onPlanSubmitted', 'onAuthRequest']) {
      expect((cb as Record<string, unknown>)[key]).toBeUndefined()
    }
  })

  it('a session that is not a worker keeps all of them', () => {
    registerSessionScopedToolCallbacks('s1', everything)
    setSessionRoleResolver(() => 'delegated')
    expect(getSessionScopedToolCallbacks('s1')!.teamsFns).toBeDefined()
    setSessionRoleResolver(null)
    expect(getSessionScopedToolCallbacks('s1')!.spawnSessionFn).toBeDefined()
  })

  it('a resolver that throws fails closed (worker)', () => {
    registerSessionScopedToolCallbacks('s1', everything)
    setSessionRoleResolver(() => { throw new Error('boom') })
    expect(getSessionScopedToolCallbacks('s1')!.spawnSessionFn).toBeUndefined()
  })
})
