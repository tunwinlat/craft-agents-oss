/**
 * Independent verification of cached-loader.ts for #101: slot starvation, failure/slot release,
 * clear() vs reads in flight, and PRIVATE_LOCKED notification counts. The last block drives the
 * loader through the real WsRpcServer/WsRpcClient pair, because a hung read is only survivable if
 * the transport settles every request (30 s timeout, connection loss).
 */
import { afterEach, describe, expect, it } from 'bun:test'
import { WsRpcServer, WsRpcClient } from '@craft-agent/server-core/transport'
import { createCachedLoader } from '../cached-loader'

function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}
const tick = () => new Promise(r => setTimeout(r, 0))
const locked = () => Object.assign(new Error('PRIVATE_LOCKED: This session is private.'), { code: 'PRIVATE_LOCKED' })

describe('concurrency-slot starvation', () => {
  it('characterisation: the loader has no timeout of its own, a read that never settles holds its slot', async () => {
    const started: string[] = []
    const loader = createCachedLoader((k) => { started.push(k); return new Promise<string>(() => {}) }, { concurrency: 2 })
    void loader.load('hang1'); void loader.load('hang2')
    const third = loader.load('ok')
    let settled = false
    void third.then(() => { settled = true }, () => { settled = true })
    await new Promise(r => setTimeout(r, 50))
    expect(started).toEqual(['hang1', 'hang2'])
    expect(settled).toBe(false)
    expect(loader.stats()).toMatchObject({ inFlight: 3, queued: 1 })
  })

  it('timed-out reads release their slots so queued loads run (what the transport timeout provides)', async () => {
    const read = (k: string) => k.startsWith('hang')
      ? new Promise<string>((_, reject) => setTimeout(() => reject(new Error('Request timeout: file:readDataUrl (30000ms)')), 30))
      : Promise.resolve(`data:${k}`)
    const loader = createCachedLoader(read, { concurrency: 2 })
    const h1 = loader.load('hang1'); const h2 = loader.load('hang2')
    const ok = loader.load('ok')
    await expect(h1).rejects.toThrow('Request timeout')
    await expect(h2).rejects.toThrow('Request timeout')
    expect(await ok).toBe('data:ok')
    expect(loader.stats()).toMatchObject({ inFlight: 0, queued: 0, cached: 1 })
    // the timed-out key was not cached and can be retried
    await expect(loader.load('hang1')).rejects.toThrow('Request timeout')
  })
})

describe('failure handling', () => {
  it('releases the slot on rejection and never caches the failure, for every concurrency slot', async () => {
    let n = 0
    const loader = createCachedLoader(async (k) => { if (k.startsWith('bad')) { n++; throw new Error('nope') } return k }, { concurrency: 2 })
    const results = await Promise.allSettled(['bad1', 'bad2', 'bad3', 'bad4', 'good'].map(k => loader.load(k)))
    expect(results.map(r => r.status)).toEqual(['rejected', 'rejected', 'rejected', 'rejected', 'fulfilled'])
    expect(loader.stats()).toMatchObject({ inFlight: 0, queued: 0, cached: 1 })
    await expect(loader.load('bad1')).rejects.toThrow('nope')
    expect(n).toBe(5) // bad1 was read again, not served from a cached failure
  })

  it('callers sharing a failed in-flight read all see the rejection, with no unhandled rejection', async () => {
    const d = deferred<string>()
    const loader = createCachedLoader(() => d.promise)
    const a = loader.load('k'); const b = loader.load('k')
    d.reject(new Error('boom'))
    const [ra, rb] = await Promise.allSettled([a, b])
    expect(ra.status).toBe('rejected'); expect(rb.status).toBe('rejected')
  })
})

describe('clear() and reads in flight', () => {
  it('a read in flight at clear() does not repopulate the cache, even when it was queued behind another', async () => {
    const gates: Array<ReturnType<typeof deferred<string>>> = []
    const loader = createCachedLoader(() => { const d = deferred<string>(); gates.push(d); return d.promise }, { concurrency: 1 })
    const a = loader.load('a')
    const b = loader.load('b') // queued, dispatches after the clear
    loader.clear()
    gates[0]!.resolve('A-private')
    await a
    await tick()
    expect(gates.length).toBe(2)
    expect(loader.stats().cached).toBe(0) // a: started before clear; b is not resolved yet
    gates[1]!.resolve('B')
    await b
    // b was dispatched after the relock: it is a legitimate post-clear read and may be cached
    expect(loader.stats().cached).toBe(1)
  })

  it('a load after clear() while the old read for the same key is still in flight joins that old read', async () => {
    // Documents the behaviour: inFlight is not reset by clear(), so a post-relock caller gets the pre-relock read.
    const d = deferred<string>()
    let reads = 0
    const loader = createCachedLoader(() => { reads++; return d.promise })
    const first = loader.load('a')
    loader.clear()
    const second = loader.load('a')
    d.resolve('x')
    expect(await Promise.all([first, second])).toEqual(['x', 'x'])
    expect(reads).toBe(1)
    expect(loader.stats().cached).toBe(0)
  })
})

describe('PRIVATE_LOCKED', () => {
  it('notifies once per refused read, finitely: 6 loads against a locked server call back 6 times, not in a loop', async () => {
    let calls = 0
    let locks = 0
    const loader = createCachedLoader(async () => { calls++; throw locked() }, { concurrency: 2, onPrivateLocked: () => { locks++ } })
    const r = await Promise.allSettled(['1', '2', '3', '4', '5', '6'].map(k => loader.load(k)))
    expect(r.every(x => x.status === 'rejected')).toBe(true)
    await new Promise(res => setTimeout(res, 50))
    expect(calls).toBe(6)
    expect(locks).toBe(6) // see report: one per refused read; the App handler is idempotent
  })
})

describe('over the real transport', () => {
  const TOKEN = 'test-token-with-enough-entropy-to-pass'
  const teardown: Array<() => void | Promise<void>> = []
  afterEach(async () => {
    for (const fn of teardown.splice(0).reverse()) { try { await fn() } catch { /* best effort */ } }
  })

  async function setup(requestTimeout: number) {
    const server = new WsRpcServer({ host: '127.0.0.1', port: 0, requireAuth: true, validateToken: async t => t === TOKEN, serverId: 'test' })
    server.handle('test:read', async (_ctx, key: string) => {
      if (key.startsWith('hang')) return new Promise(() => {}) // never answers
      return `data:${key}`
    })
    await server.listen()
    teardown.push(() => server.close())
    const client = new WsRpcClient(`ws://127.0.0.1:${server.port}`, { token: TOKEN, workspaceId: 'ws', autoReconnect: false, requestTimeout })
    client.connect()
    teardown.push(() => client.destroy())
    const start = Date.now()
    while (!client.isConnected) {
      if (Date.now() - start > 3000) throw new Error('not connected')
      await new Promise(r => setTimeout(r, 10))
    }
    return { server, client }
  }

  it('two hung RPCs do not block later image loads past the request timeout', async () => {
    const { client } = await setup(300)
    const loader = createCachedLoader((k) => client.invoke('test:read', k), { concurrency: 2 })
    const t0 = Date.now()
    const h1 = loader.load('hang1').catch((e: Error) => e.message)
    const h2 = loader.load('hang2').catch((e: Error) => e.message)
    const ok = await loader.load('img')
    expect(ok).toBe('data:img')
    expect(Date.now() - t0).toBeGreaterThanOrEqual(250) // it had to wait for the timeout...
    expect(Date.now() - t0).toBeLessThan(2000)          // ...but not forever
    expect(await h1).toMatch(/Request timeout/)
    expect(await h2).toMatch(/Request timeout/)
    expect(loader.stats()).toMatchObject({ inFlight: 0, queued: 0 })
  })

  it('a connection lost with reads in flight rejects them and frees the slots', async () => {
    const { client } = await setup(30_000)
    const loader = createCachedLoader((k) => client.invoke('test:read', k), { concurrency: 2 })
    const h1 = loader.load('hang1').catch((e: Error) => e.message)
    const h2 = loader.load('hang2').catch((e: Error) => e.message)
    const queued = loader.load('img').catch((e: Error) => e.message)
    await new Promise(r => setTimeout(r, 100))
    client.destroy() // stands in for the socket dropping
    expect(await h1).toMatch(/Client destroyed|Connection lost/)
    expect(await h2).toMatch(/Client destroyed|Connection lost/)
    expect(await queued).toMatch(/destroyed|Not connected|Connection lost/) // fails fast instead of waiting
    expect(loader.stats()).toMatchObject({ inFlight: 0, queued: 0 })
  })
})
