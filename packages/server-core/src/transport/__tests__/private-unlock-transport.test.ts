/**
 * Private unlock over the real transport (#14):
 * - a guarded handler's PRIVATE_LOCKED reaches the client with `err.code` and the message token
 * - the unlock is keyed by clientId, so it survives a reconnect inside the reconnect window
 * - `onClientGone` fires only once the reconnect window runs out, and forgets the unlock
 */

import { afterEach, describe, expect, it } from 'bun:test'
import { WsRpcServer } from '../server'
import { WsRpcClient } from '../client'
import { PrivateUnlockStore, assertCanSeeSession } from '../../sessions/private-access'

const TEST_TOKEN = 'test-token-with-enough-entropy-to-pass'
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

async function waitConnected(client: WsRpcClient): Promise<void> {
  await waitUntil(() => client.isConnected)
}

async function start(reconnectWindowMs: number) {
  const store = new PrivateUnlockStore()
  const gone: string[] = []
  const server = new WsRpcServer({
    host: '127.0.0.1',
    port: 0,
    requireAuth: true,
    validateToken: async (t) => t === TEST_TOKEN,
    serverId: 'test',
    reconnectWindowMs,
    onClientGone: (clientId) => {
      gone.push(clientId)
      store.forgetClient(clientId)
    },
  })
  const session = { id: 'p1', workspaceId: 'ws-a', isPrivate: true }
  server.handle('test:unlock', async (ctx) => { store.unlock(ctx.clientId, 'ws-a'); return ctx.clientId })
  server.handle('test:read', async (ctx) => { assertCanSeeSession(ctx, session, store); return 'content' })
  await server.listen()
  teardown.push(() => server.close())

  const client = new WsRpcClient(`ws://127.0.0.1:${server.port}`, {
    token: TEST_TOKEN,
    workspaceId: 'ws-a',
    autoReconnect: false,
  })
  client.connect()
  teardown.push(() => client.destroy())
  await waitConnected(client)
  return { server, client, store, gone }
}

describe('Private unlock over the transport', () => {
  it('PRIVATE_LOCKED reaches the client with its code and the message token', async () => {
    const { client } = await start(60_000)
    const err = await client.invoke('test:read').then(() => null, (e: unknown) => e as Error & { code?: string })
    expect(err).not.toBeNull()
    expect(err!.code).toBe('PRIVATE_LOCKED')
    expect(err!.message).toMatch(/\bPRIVATE_LOCKED\b/)
  })

  it('keeps the unlock across a reconnect inside the window (same clientId)', async () => {
    const { client, store, gone } = await start(5_000)
    const clientId = await client.invoke('test:unlock')
    expect(await client.invoke('test:read')).toBe('content')

    client.reconnectNow()
    await waitConnected(client)
    // Same connection identity, so the unlock still applies and nothing was forgotten
    expect(await client.invoke('test:read')).toBe('content')
    expect(gone).toEqual([])
    expect(store.isUnlocked(clientId, 'ws-a')).toBe(true)
  })

  it('forgets the unlock once the client is gone past the reconnect window', async () => {
    const { client, store, gone } = await start(50)
    const clientId = await client.invoke('test:unlock')
    expect(store.isUnlocked(clientId, 'ws-a')).toBe(true)

    client.destroy()
    await waitUntil(() => gone.includes(clientId))
    expect(store.isUnlocked(clientId, 'ws-a')).toBe(false)
  })
})
