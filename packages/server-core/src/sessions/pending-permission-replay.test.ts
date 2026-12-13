/**
 * Pending permission prompts for a client that (re)loads or reconnects (#23): the renderer learns of
 * prompts only from live `permission_request` events, so it asks `sessions:getPendingPermissions` for
 * the ones still waiting and replaces its own with them. Real SessionManager and RPC handler; the
 * transport is a stand-in that calls the handler with a connection's context.
 */
import { beforeEach, describe, expect, it, mock } from 'bun:test'
import { RPC_CHANNELS, type PermissionRequest } from '@craft-agent/shared/protocol'
import type { HandlerFn, RequestContext, RpcServer } from '../transport/types'
import type { HandlerDeps } from '../handlers/handler-deps'
import { registerSessionsHandlers } from '../handlers/rpc/sessions'
import { PrivateUnlockStore } from './private-access'
import { SessionManager, createManagedSession } from './SessionManager.ts'

type Internals = {
  sessions: Map<string, any>
  pendingPermissionRequests: Map<string, any>
  recordShownPermissionPrompt(managed: unknown, prompt: PermissionRequest): void
}

const workspace = (id: string) => ({ id, name: id, rootPath: '/nonexistent', createdAt: 1 })

describe('pending permission prompts on (re)connect (#23)', () => {
  let sm: SessionManager
  let internals: Internals
  let store: PrivateUnlockStore
  let now: number
  let handlers: Map<string, HandlerFn>
  let events: Array<{ type: string; [key: string]: unknown }>

  beforeEach(() => {
    sm = new SessionManager()
    internals = sm as unknown as Internals
    events = []
    sm.setEventSink((_channel, _target, event) => events.push(event as never))
    for (const [id, ws, isPrivate] of [['pub', 'ws-a', false], ['priv', 'ws-a', true], ['other', 'ws-b', false]] as const) {
      const managed = createManagedSession({ id, name: id }, workspace(ws) as never, { messagesLoaded: true })
      managed.agent = { respondToPermission: mock(() => {}) } as never
      if (isPrivate) managed.isPrivate = true
      internals.sessions.set(id, managed)
    }

    now = 1_000_000
    store = new PrivateUnlockStore(() => now)
    handlers = new Map()
    const server: RpcServer = {
      handle(channel, handler) { handlers.set(channel, handler) },
      push() {},
      async invokeClient() { return undefined },
      hasClientCapability() { return false },
      findClientsWithCapability() { return [] },
    }
    const logger = { info() {}, warn() {}, error() {}, debug() {} }
    // A fresh SessionManager never loads sessions from disk; the handler waits for that first
    const sessionManager = Object.assign(Object.create(sm), { waitForSessionsLoaded: async () => {} })
    registerSessionsHandlers(server, { sessionManager, platform: { logger }, privateUnlocks: store } as unknown as HandlerDeps)
  })

  /** What the agent asking does: register the request, then show it to clients (emitPrompt). */
  function ask(sessionId: string, requestId: string, extra: Partial<PermissionRequest> = {}) {
    internals.pendingPermissionRequests.set(requestId, { sessionId, type: extra.type })
    const prompt = { requestId, sessionId, toolName: 'Bash', description: `run ${requestId}`, command: 'ls', ...extra } as PermissionRequest
    internals.recordShownPermissionPrompt(internals.sessions.get(sessionId), prompt)
    return prompt
  }

  /** A newly connected client of `workspaceId` asks for the pending prompts. */
  async function fetchAs(clientId: string, workspaceId: string | null): Promise<PermissionRequest[]> {
    const ctx: RequestContext = { clientId, workspaceId, webContentsId: null }
    return handlers.get(RPC_CHANNELS.sessions.GET_PENDING_PERMISSIONS)!(ctx)
  }
  const idsOf = (prompts: PermissionRequest[]) => prompts.map(p => p.requestId)

  it('gives a newly connected client the prompts still pending, as permission_request sent them', async () => {
    const first = ask('pub', 'req-1')
    const second = ask('pub', 'req-2', { type: 'admin_approval', reason: 'needs root' } as Partial<PermissionRequest>)

    const prompts = await fetchAs('fresh-client', 'ws-a')

    expect(prompts).toEqual([first, second])
  })

  it('leaves out a prompt once it is answered', async () => {
    ask('pub', 'req-1')
    ask('pub', 'req-2')
    expect(sm.respondToPermission('pub', 'req-1', true, false)).toBe(true)

    expect(idsOf(await fetchAs('fresh-client', 'ws-a'))).toEqual(['req-2'])
  })

  it('leaves out a prompt not shown yet (risk badges still computing)', async () => {
    internals.pendingPermissionRequests.set('req-hidden', { sessionId: 'pub' })

    expect(await fetchAs('fresh-client', 'ws-a')).toEqual([])
  })

  it('leaves out prompts of a session stopped, rebuilt or deleted since', async () => {
    ask('pub', 'req-stopped')
    internals.sessions.get('pub').stopEpoch = 1
    expect(await fetchAs('c', 'ws-a')).toEqual([])

    ask('pub', 'req-rebuilt')
    internals.sessions.get('pub').agent = { respondToPermission() {} }
    expect(await fetchAs('c', 'ws-a')).toEqual([])

    ask('pub', 'req-deleted')
    internals.sessions.delete('pub')
    expect(await fetchAs('c', 'ws-a')).toEqual([])
  })

  it('gives a connection only the prompts of its own workspace', async () => {
    ask('pub', 'req-a')
    ask('other', 'req-b')

    expect(idsOf(await fetchAs('c', 'ws-a'))).toEqual(['req-a'])
    expect(idsOf(await fetchAs('c', 'ws-b'))).toEqual(['req-b'])
    expect(await fetchAs('c', 'ws-unknown')).toEqual([])
    // No workspace for the connection: nothing, rather than every workspace's prompts
    expect(await fetchAs('c', null)).toEqual([])
  })

  it("holds back a private session's prompts from a connection that hasn't unlocked Private", async () => {
    ask('pub', 'req-pub')
    ask('priv', 'req-priv', { description: 'SECRET command' })

    expect(idsOf(await fetchAs('locked', 'ws-a'))).toEqual(['req-pub'])

    store.unlock('unlocked', 'ws-a')
    expect(idsOf(await fetchAs('unlocked', 'ws-a'))).toEqual(['req-pub', 'req-priv'])
    // Still locked for every other connection
    expect(idsOf(await fetchAs('locked', 'ws-a'))).toEqual(['req-pub'])
  })

  it("doesn't extend the Private unlock (not a call a person makes)", async () => {
    ask('priv', 'req-priv')
    store.unlock('unlocked', 'ws-a')
    now += store.ttlMs - 1
    expect(idsOf(await fetchAs('unlocked', 'ws-a'))).toEqual(['req-priv'])
    now += 2
    expect(await fetchAs('unlocked', 'ws-a')).toEqual([])
  })

  it('records a shown prompt only for a request pending in that session', () => {
    internals.recordShownPermissionPrompt(internals.sessions.get('pub'), { requestId: 'not-pending', sessionId: 'pub' } as PermissionRequest)
    expect(internals.pendingPermissionRequests.has('not-pending')).toBe(false)
    internals.pendingPermissionRequests.set('req-x', { sessionId: 'other' })
    internals.recordShownPermissionPrompt(internals.sessions.get('pub'), { requestId: 'req-x', sessionId: 'pub' } as PermissionRequest)
    expect(internals.pendingPermissionRequests.get('req-x').shown).toBeUndefined()
  })
})
