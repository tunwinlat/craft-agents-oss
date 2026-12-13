/**
 * The Private push filter over the real transport (#14): two connections in the same workspace,
 * one unlocked and one locked, while a private session streams. Also: a public session reaches
 * both, an unlock that expires mid-stream stops content, and replay after a reconnect is filtered
 * again with the client's access at replay time.
 */

import { afterEach, describe, expect, it } from 'bun:test'
import WebSocket from 'ws'
import { PROTOCOL_VERSION, RPC_CHANNELS, type MessageEnvelope, type SessionEvent } from '@craft-agent/shared/protocol'
import { WsRpcServer } from '../server'
import { WsRpcClient } from '../client'
import { serializeEnvelope, deserializeEnvelope } from '../codec'
import { PRIVATE_UNLOCK_TTL_MS, PrivateUnlockStore, type PrivateSessionRef } from '../../sessions/private-access'
import { createPrivatePushFilter } from '../../sessions/private-events'

const TEST_TOKEN = 'test-token-with-enough-entropy-to-pass'
const WS = 'ws-a'
const teardown: Array<() => void | Promise<void>> = []

afterEach(async () => {
  for (const fn of teardown.splice(0).reverse()) {
    try { await fn() } catch { /* best-effort */ }
  }
})

async function waitUntil(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error('condition not met in time')
    await new Promise(r => setTimeout(r, 10))
  }
}

/** Let in-flight frames arrive (the transport is local, a few ticks are plenty). */
const settle = () => new Promise(r => setTimeout(r, 60))

async function start() {
  let now = 10_000_000
  const store = new PrivateUnlockStore(() => now)
  const sessions = new Map<string, PrivateSessionRef>([
    ['priv', { isPrivate: true, workspaceId: WS }],
    ['pub', { isPrivate: false, workspaceId: WS }],
  ])
  const server = new WsRpcServer({
    host: '127.0.0.1',
    port: 0,
    requireAuth: true,
    validateToken: async (t) => t === TEST_TOKEN,
    serverId: 'test',
    reconnectWindowMs: 10_000,
    pushFilter: createPrivatePushFilter(id => sessions.get(id) ?? null, store),
  })
  server.handle('test:unlock', async (ctx) => { store.unlock(ctx.clientId, WS); return ctx.clientId })
  server.handle('test:whoami', async (ctx) => ctx.clientId)
  await server.listen()
  teardown.push(() => server.close())

  const connect = async () => {
    const client = new WsRpcClient(`ws://127.0.0.1:${server.port}`, { token: TEST_TOKEN, workspaceId: WS, autoReconnect: false })
    const events: SessionEvent[] = []
    client.on(RPC_CHANNELS.sessions.EVENT, (event: SessionEvent) => events.push(event))
    client.connect()
    teardown.push(() => client.destroy())
    await waitUntil(() => client.isConnected)
    return { client, events }
  }

  const emit = (event: SessionEvent) => server.push(RPC_CHANNELS.sessions.EVENT, { to: 'workspace', workspaceId: WS }, event)
  return { server, store, sessions, connect, emit, advance: (ms: number) => { now += ms } }
}

const privateRun = (sessionId: string): SessionEvent[] => [
  { type: 'user_message', sessionId, status: 'accepted', message: { id: 'm', role: 'user', content: 'SECRET question', timestamp: 1 } as never },
  { type: 'title_generated', sessionId, title: 'SECRET title' },
  { type: 'text_delta', sessionId, delta: 'SECRET delta', turnId: 't' },
  { type: 'tool_start', sessionId, toolName: 'Bash', toolUseId: 'u', toolInput: { command: 'cat SECRET' } },
  { type: 'tool_result', sessionId, toolUseId: 'u', toolName: 'Bash', result: 'SECRET output' },
  { type: 'text_complete', sessionId, text: 'SECRET answer' },
  { type: 'complete', sessionId, hasUnread: true, tokenUsage: { inputTokens: 42 } as never },
]

describe('Private sessions on the event stream', () => {
  it('sends a private session\'s content only to the unlocked connection; the locked one gets the Private and delete signals', async () => {
    const { connect, emit } = await start()
    const unlocked = await connect()
    const locked = await connect()
    await unlocked.client.invoke('test:unlock')

    const run = privateRun('priv')
    const movedIn: SessionEvent = { type: 'session_metadata_changed', sessionId: 'priv', changes: { isPrivate: true } }
    const deleted: SessionEvent = { type: 'session_deleted', sessionId: 'priv' }
    for (const event of [movedIn, ...run, deleted]) emit(event)

    await waitUntil(() => unlocked.events.length === run.length + 2)
    await settle()
    expect(unlocked.events).toEqual([movedIn, ...run, deleted])

    expect(JSON.stringify(locked.events)).not.toMatch(/SECRET/)
    expect(locked.events).toEqual([
      movedIn,
      { type: 'complete', sessionId: 'priv', hasUnread: true },
      deleted,
    ])
  })

  it('sends a non-private session\'s events unchanged to both connections', async () => {
    const { connect, emit } = await start()
    const unlocked = await connect()
    const locked = await connect()
    await unlocked.client.invoke('test:unlock')

    const run = privateRun('pub')
    for (const event of run) emit(event)
    await waitUntil(() => unlocked.events.length === run.length && locked.events.length === run.length)
    expect(unlocked.events).toEqual(run)
    expect(locked.events).toEqual(run)
  })

  it('stops sending content once the unlock expires mid-stream', async () => {
    const { connect, emit, advance } = await start()
    const viewer = await connect()
    await viewer.client.invoke('test:unlock')

    emit({ type: 'text_delta', sessionId: 'priv', delta: 'first', turnId: 't' })
    await waitUntil(() => viewer.events.length === 1)

    advance(PRIVATE_UNLOCK_TTL_MS)
    emit({ type: 'text_delta', sessionId: 'priv', delta: 'SECRET after expiry', turnId: 't' })
    emit({ type: 'complete', sessionId: 'priv' })
    await waitUntil(() => viewer.events.length === 2)
    await settle()
    expect(viewer.events).toEqual([
      { type: 'text_delta', sessionId: 'priv', delta: 'first', turnId: 't' },
      { type: 'complete', sessionId: 'priv' },
    ])
  })

  it('filters replay after a reconnect with the client\'s access at replay time', async () => {
    const { server, connect, emit, advance } = await start()
    const viewer = await connect()
    const clientId = await viewer.client.invoke('test:unlock') as string
    viewer.client.destroy()
    await waitUntil(() => server.getConnectedClientCount() === 0)

    // Buffered while away and unlocked: full content
    emit({ type: 'user_message', sessionId: 'priv', status: 'accepted', message: { id: 'm', role: 'user', content: 'SECRET buffered', timestamp: 1 } as never })
    emit({ type: 'session_metadata_changed', sessionId: 'priv', changes: { isPrivate: true, model: 'SECRET-model' } })
    emit({ type: 'text_delta', sessionId: 'pub', delta: 'public delta' })
    // The unlock runs out before the client comes back
    advance(PRIVATE_UNLOCK_TTL_MS)

    const replayed = await rawReconnect(server.port, clientId, 0)
    expect(JSON.stringify(replayed)).not.toMatch(/SECRET/)
    expect(replayed.map(e => e.args?.[0])).toEqual([
      { type: 'session_metadata_changed', sessionId: 'priv', changes: { isPrivate: true } },
      { type: 'text_delta', sessionId: 'pub', delta: 'public delta' },
    ])
    // Rebuilt envelopes keep the event's original seq; the dropped event is just skipped
    expect(replayed.map(e => e.seq)).toEqual([2, 3])
  })

  it('replays buffered content to a client that is still unlocked', async () => {
    const { server, connect, emit } = await start()
    const viewer = await connect()
    const clientId = await viewer.client.invoke('test:unlock') as string
    viewer.client.destroy()
    await waitUntil(() => server.getConnectedClientCount() === 0)

    const delta: SessionEvent = { type: 'text_delta', sessionId: 'priv', delta: 'still yours' }
    emit(delta)
    const replayed = await rawReconnect(server.port, clientId, 0)
    expect(replayed.map(e => e.args?.[0])).toEqual([delta])
  })
})

/** Reconnect under `clientId` with a raw socket and collect the replayed events. */
async function rawReconnect(port: number, clientId: string, lastSeq: number): Promise<MessageEnvelope[]> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`)
  teardown.push(() => ws.close())
  const events: MessageEnvelope[] = []
  let acked = false
  ws.on('message', (raw) => {
    const envelope = deserializeEnvelope(raw.toString())
    if (envelope.type === 'handshake_ack') {
      expect(envelope.reconnected).toBe(true)
      expect(envelope.stale).toBeUndefined()
      acked = true
    } else if (envelope.type === 'event') {
      events.push(envelope)
    }
  })
  await new Promise<void>((resolve, reject) => { ws.once('open', () => resolve()); ws.once('error', reject) })
  ws.send(serializeEnvelope({
    id: 'hs',
    type: 'handshake',
    protocolVersion: PROTOCOL_VERSION,
    token: TEST_TOKEN,
    workspaceId: WS,
    reconnectClientId: clientId,
    lastSeq,
  }))
  await waitUntil(() => acked)
  await settle()
  return events
}
