/**
 * Web UI login rate limiting per client behind a reverse proxy (fork issue #16).
 *
 * - The key is the socket peer; X-Forwarded-For counts only when the peer is a trusted proxy,
 *   and then the right-most entry that is not itself a trusted proxy. X-Real-IP never counts.
 * - POST /api/auth requires Content-Type application/json (415 otherwise) before any accounting.
 * - The global cap counts only failed password checks, so one noisy client cannot lock out others.
 */

import { afterEach, describe, expect, it } from 'bun:test'
import { createServer as createNodeServer, type Server as NodeServer } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWebuiHandler, isJsonContentType, startWebuiHttpServer, type WebuiHandler } from '../http-server'
import { nodeHttpAdapter } from '../node-adapter'
import { broadTrustedProxyEntries, normalizeIp, parseTrustedProxies, resolveClientKey, UNKNOWN_PEER_KEY } from '../client-ip'
import { RateLimiter } from '../auth'

const PASSWORD = 'test-password'
const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any

const cleanups: Array<() => void | Promise<void>> = []

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try { await fn() } catch { /* best-effort */ }
  }
})

function webuiDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'craft-webui-ratelimit-'))
  writeFileSync(join(dir, 'login.html'), '<!doctype html><html><body>login</body></html>')
  writeFileSync(join(dir, 'index.html'), '<!doctype html><html><body>app</body></html>')
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function makeHandler(trustedProxies?: string[]): WebuiHandler {
  const handler = createWebuiHandler({
    webuiDir: webuiDir(),
    secret: 'test-secret',
    password: PASSWORD,
    wsProtocol: 'ws',
    wsPort: 9100,
    getHealthCheck: () => ({ status: 'ok' }),
    logger,
    trustedProxies,
  })
  cleanups.push(() => handler.dispose())
  return handler
}

function loginRequest(opts: { password?: string; contentType?: string | null; headers?: Record<string, string> } = {}): Request {
  const headers: Record<string, string> = { ...opts.headers }
  if (opts.contentType !== null) headers['Content-Type'] = opts.contentType ?? 'application/json'
  return new Request('http://127.0.0.1:9100/api/auth', {
    method: 'POST',
    headers,
    body: JSON.stringify({ password: opts.password ?? 'wrong-password' }),
  })
}

async function login(handler: WebuiHandler, peer: string | null, opts: Parameters<typeof loginRequest>[0] = {}): Promise<number> {
  const res = await handler.fetch(loginRequest(opts), peer === null ? undefined : { remoteAddress: peer })
  return res.status
}

/** Statuses of `n` failed logins. */
async function failLogins(handler: WebuiHandler, n: number, peer: string | null, headers?: Record<string, string>): Promise<number[]> {
  const statuses: number[] = []
  for (let i = 0; i < n; i++) statuses.push(await login(handler, peer, { headers }))
  return statuses
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

describe('normalizeIp', () => {
  it('unwraps IPv4-mapped IPv6 and strips ports, brackets and zones', () => {
    expect(normalizeIp('::ffff:127.0.0.1')).toBe('127.0.0.1')
    expect(normalizeIp('::FFFF:7f00:1')).toBe('127.0.0.1')
    expect(normalizeIp('203.0.113.7:51234')).toBe('203.0.113.7')
    expect(normalizeIp('[2001:DB8::1]:443')).toBe('2001:db8::1')
    expect(normalizeIp('fe80::1%eth0')).toBe('fe80::1')
    expect(normalizeIp('0:0:0:0:0:0:0:1')).toBe('::1')
  })

  it('rejects non-addresses', () => {
    expect(normalizeIp('unknown')).toBeNull()
    expect(normalizeIp('')).toBeNull()
    expect(normalizeIp(null)).toBeNull()
    expect(normalizeIp('example.com')).toBeNull()
  })
})

describe('parseTrustedProxies', () => {
  it('accepts addresses, IPv4-mapped addresses and CIDR blocks', () => {
    const proxies = parseTrustedProxies(' 127.0.0.1, ::ffff:10.0.0.1 ,, 100.64.0.0/10, fd7a:115c:a1e0::/48 ')
    expect(proxies.entries).toEqual(['127.0.0.1', '10.0.0.1', '100.64.0.0/10', 'fd7a:115c:a1e0::/48'])
    expect(proxies.has('127.0.0.1')).toBe(true)
    expect(proxies.has('10.0.0.1')).toBe(true)
    expect(proxies.has('100.100.1.2')).toBe(true)
    expect(proxies.has('100.128.0.1')).toBe(false)
    expect(proxies.has('fd7a:115c:a1e0::5')).toBe(true)
    expect(proxies.has('203.0.113.1')).toBe(false)
  })

  it('is empty by default', () => {
    expect(parseTrustedProxies(undefined).entries).toEqual([])
    expect(parseTrustedProxies('').has('127.0.0.1')).toBe(false)
  })

  it('throws on invalid entries', () => {
    expect(() => parseTrustedProxies('localhost')).toThrow()
    expect(() => parseTrustedProxies('10.0.0.0/33')).toThrow()
    expect(() => parseTrustedProxies('10.0.0.0/x')).toThrow()
    expect(() => parseTrustedProxies('*')).toThrow()
  })
})

describe('resolveClientKey', () => {
  const proxies = parseTrustedProxies('127.0.0.1,10.0.0.0/8')

  it('keys on the peer when it is not a trusted proxy (spoofed XFF ignored)', () => {
    expect(resolveClientKey('203.0.113.9', '198.51.100.1', proxies)).toBe('203.0.113.9')
    expect(resolveClientKey('203.0.113.9', '198.51.100.1', parseTrustedProxies(''))).toBe('203.0.113.9')
  })

  it('keys on the right-most non-trusted XFF entry behind a trusted proxy', () => {
    expect(resolveClientKey('::ffff:127.0.0.1', '100.101.102.103', proxies)).toBe('100.101.102.103')
    // A client-supplied left-most entry is ignored.
    expect(resolveClientKey('127.0.0.1', '1.1.1.1, 100.101.102.103', proxies)).toBe('100.101.102.103')
    // Multiple trusted hops are skipped.
    expect(resolveClientKey('127.0.0.1', '1.1.1.1, 100.101.102.103, 10.1.2.3', proxies)).toBe('100.101.102.103')
  })

  it('falls back safely', () => {
    expect(resolveClientKey(undefined, '1.1.1.1', proxies)).toBe(UNKNOWN_PEER_KEY)
    expect(resolveClientKey('127.0.0.1', null, proxies)).toBe('127.0.0.1')
    expect(resolveClientKey('127.0.0.1', '10.0.0.7, 127.0.0.1', proxies)).toBe('10.0.0.7')
    expect(resolveClientKey('127.0.0.1', 'garbage, 10.0.0.7', proxies)).toBe('10.0.0.7')
    expect(resolveClientKey('127.0.0.1', 'garbage', proxies)).toBe('127.0.0.1')
  })

  it('skips empty XFF entries', () => {
    expect(resolveClientKey('127.0.0.1', '100.64.0.5,', proxies)).toBe('100.64.0.5')
    expect(resolveClientKey('127.0.0.1', '100.64.0.5, , 10.0.0.1', proxies)).toBe('100.64.0.5')
    expect(resolveClientKey('127.0.0.1', ' , ', proxies)).toBe('127.0.0.1')
  })
})

describe('broadTrustedProxyEntries', () => {
  it('flags /0 and very short prefixes only', () => {
    const entries = parseTrustedProxies('0.0.0.0/0,::/0,10.0.0.0/7,10.0.0.0/8,100.64.0.0/10,2001:db8::/31,2001:db8::/32,127.0.0.1').entries
    expect(broadTrustedProxyEntries(entries)).toEqual(['0.0.0.0/0', '::/0', '10.0.0.0/7', '2001:db8::/31'])
  })
})

describe('isJsonContentType', () => {
  it('parses the media type rather than matching a substring', () => {
    expect(isJsonContentType('application/json')).toBe(true)
    expect(isJsonContentType('Application/JSON; charset=utf-8')).toBe(true)
    expect(isJsonContentType('text/plain;x=application/json')).toBe(false)
    expect(isJsonContentType('application/json-patch+json')).toBe(false)
    expect(isJsonContentType('text/plain')).toBe(false)
    expect(isJsonContentType(null)).toBe(false)
  })
})

describe('RateLimiter', () => {
  it('counts only failures toward the global cap; released and blocked attempts do not', () => {
    const limiter = new RateLimiter(5, 60_000, 3)
    // One key: 5 allowed (each released, e.g. a success or a 400), 45 blocked by its own limit.
    for (let i = 0; i < 50; i++) {
      if (limiter.check('a')) limiter.release()
    }
    for (const key of ['b', 'c', 'd']) {
      expect(limiter.check(key)).toBe(true)
      limiter.recordFailure()
    }
    expect(limiter.check('e')).toBe(false)
  })

  it('reserves global slots synchronously, so concurrent attempts cannot exceed the cap', () => {
    const limiter = new RateLimiter(5, 60_000, 3)
    // Three in flight, none settled yet: a fourth is refused.
    expect([limiter.check('a'), limiter.check('b'), limiter.check('c'), limiter.check('d')]).toEqual([true, true, true, false])
    // Releasing one (e.g. a successful login) frees its slot; a failure keeps it.
    limiter.release()
    expect(limiter.check('e')).toBe(true)
    limiter.recordFailure(); limiter.recordFailure(); limiter.recordFailure()
    expect(limiter.check('f')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

describe('POST /api/auth rate limiting', () => {
  it('ignores X-Forwarded-For from an untrusted peer', async () => {
    const handler = makeHandler(['127.0.0.1'])
    const statuses: number[] = []
    for (let i = 0; i < 6; i++) {
      statuses.push(await login(handler, '203.0.113.9', { headers: { 'X-Forwarded-For': `198.51.100.${i}` } }))
    }
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429])
  })

  it('ignores X-Forwarded-For entirely when no trusted proxies are configured', async () => {
    const handler = makeHandler()
    const statuses: number[] = []
    for (let i = 0; i < 6; i++) {
      statuses.push(await login(handler, '127.0.0.1', { headers: { 'X-Forwarded-For': `198.51.100.${i}` } }))
    }
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429])
  })

  it('gives two clients behind a trusted proxy independent buckets', async () => {
    const handler = makeHandler(['127.0.0.1'])
    expect(await failLogins(handler, 6, '::ffff:127.0.0.1', { 'X-Forwarded-For': '100.64.0.1' })).toEqual([401, 401, 401, 401, 401, 429])
    expect(await login(handler, '127.0.0.1', { headers: { 'X-Forwarded-For': '100.64.0.2' } })).toBe(401)
    expect(await login(handler, '127.0.0.1', { password: PASSWORD, headers: { 'X-Forwarded-For': '100.64.0.2' } })).toBe(200)
  })

  it('does not trust X-Real-IP, even from a trusted proxy', async () => {
    const handler = makeHandler(['127.0.0.1'])
    const statuses: number[] = []
    for (let i = 0; i < 6; i++) {
      statuses.push(await login(handler, '127.0.0.1', { headers: { 'X-Real-IP': `198.51.100.${i}` } }))
    }
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429])
  })

  it('does not let one client hammering the endpoint lock out another', async () => {
    const handler = makeHandler(['127.0.0.1'])
    const hammer = await failLogins(handler, 30, '127.0.0.1', { 'X-Forwarded-For': '100.64.0.66' })
    expect(hammer.filter(s => s === 429)).toHaveLength(25)
    expect(await login(handler, '127.0.0.1', { headers: { 'X-Forwarded-For': '100.64.0.7' } })).toBe(401)
    expect(await login(handler, '127.0.0.1', { password: PASSWORD, headers: { 'X-Forwarded-For': '100.64.0.7' } })).toBe(200)
  })

  it('still applies the global failure cap across many clients', async () => {
    const handler = makeHandler(['127.0.0.1'])
    // 6 clients × 5 failures = 30 failures = the global cap.
    for (let c = 1; c <= 6; c++) {
      expect(await failLogins(handler, 5, '127.0.0.1', { 'X-Forwarded-For': `100.64.1.${c}` })).toEqual([401, 401, 401, 401, 401])
    }
    expect(await login(handler, '127.0.0.1', { password: PASSWORD, headers: { 'X-Forwarded-For': '100.64.1.7' } })).toBe(429)
  }, 30_000) // 30 argon2id verifications

  it('bounds the global cap under concurrency (40 peers at once → at most 30 password checks)', async () => {
    const handler = makeHandler()
    const statuses = await Promise.all(
      Array.from({ length: 40 }, (_, i) => login(handler, `2001:db8::${i + 1}`)),
    )
    const unauthorized = statuses.filter(s => s === 401).length
    expect(unauthorized).toBeLessThanOrEqual(30)
    expect(unauthorized + statuses.filter(s => s === 429).length).toBe(40)
  }, 60_000) // up to 30 argon2id verifications

  it('releases the global slot of a request that is not a failed password check', async () => {
    const handler = makeHandler()
    // 40 malformed bodies (400) from 40 peers reserve and release; none count as failures.
    for (let i = 0; i < 40; i++) {
      const res = await handler.fetch(new Request('http://127.0.0.1:9100/api/auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: i % 2 ? 'not json' : 'null',
      }), { remoteAddress: `198.51.100.${i + 1}` })
      expect(res.status).toBe(400)
    }
    expect(await login(handler, '203.0.113.99', { password: PASSWORD })).toBe(200)
  })

  it('does not hold a rate-limit slot while a request body is still arriving', async () => {
    const handler = makeHandler()
    // 30 = the global cap: with a slot reserved before the body is read, these would hold all of them.
    const streams: Array<ReadableStreamDefaultController<Uint8Array>> = []
    const stalled = Array.from({ length: 30 }, (_, i) => handler.fetch(new Request('http://127.0.0.1:9100/api/auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"password":'))
          streams.push(controller) // never closed until the end of the test
        },
      }),
      duplex: 'half', // required for a streaming request body
    }), { remoteAddress: `198.51.100.${i + 1}` }))
    await Bun.sleep(50)

    expect(await login(handler, '203.0.113.50', { password: PASSWORD })).toBe(200)

    // Finishing the stalled bodies with invalid JSON is a 400, not a counted attempt.
    for (const controller of streams) controller.close()
    expect((await Promise.all(stalled)).map(r => r.status)).toEqual(Array(30).fill(400))
  })

  it('does not count malformed requests against the per-client budget', async () => {
    const handler = makeHandler()
    const peer = '203.0.113.30'
    for (let i = 0; i < 10; i++) {
      const res = await handler.fetch(new Request('http://127.0.0.1:9100/api/auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: i % 2 ? '{}' : 'not json',
      }), { remoteAddress: peer })
      expect(res.status).toBe(400)
    }
    expect(await failLogins(handler, 6, peer)).toEqual([401, 401, 401, 401, 401, 429])
  })

  it('rejects non-JSON Content-Types with 415 before any rate-limit accounting', async () => {
    const handler = makeHandler()
    const peer = '203.0.113.20'
    for (let i = 0; i < 10; i++) {
      expect(await login(handler, peer, { contentType: 'text/plain' })).toBe(415)
      expect(await login(handler, peer, { contentType: null })).toBe(415)
      expect(await login(handler, peer, { contentType: 'text/plain;x=application/json' })).toBe(415)
    }
    // The per-client budget is untouched: five failures, then the limit.
    expect(await failLogins(handler, 6, peer)).toEqual([401, 401, 401, 401, 401, 429])
  })

  it('accepts application/json with parameters', async () => {
    const handler = makeHandler()
    expect(await login(handler, '203.0.113.21', { password: PASSWORD, contentType: 'application/json; charset=utf-8' })).toBe(200)
  })

  it('keys on a shared bucket when the peer address is unknown', async () => {
    const handler = makeHandler(['127.0.0.1'])
    const statuses: number[] = []
    for (let i = 0; i < 6; i++) {
      statuses.push(await login(handler, null, { headers: { 'X-Forwarded-For': `100.64.2.${i}` } }))
    }
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429])
  })
})

// ---------------------------------------------------------------------------
// Peer address plumbing on both server paths
// ---------------------------------------------------------------------------

async function postLogin(baseUrl: string, forwardedFor: string): Promise<number> {
  const res = await fetch(`${baseUrl}/api/auth`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': forwardedFor },
    body: JSON.stringify({ password: 'wrong-password' }),
  })
  return res.status
}

async function expectPerClientBuckets(baseUrl: string): Promise<void> {
  // Only reachable if the server passed the loopback peer through and it matched the trusted set.
  const first: number[] = []
  for (let i = 0; i < 6; i++) first.push(await postLogin(baseUrl, '100.64.3.1'))
  expect(first).toEqual([401, 401, 401, 401, 401, 429])
  expect(await postLogin(baseUrl, '100.64.3.2')).toBe(401)
}

describe('peer address plumbing', () => {
  it('Node adapter passes socket.remoteAddress', async () => {
    const handler = makeHandler(['127.0.0.1', '::1'])
    const server: NodeServer = createNodeServer(nodeHttpAdapter(handler.fetch))
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())))
    const port = (server.address() as { port: number }).port
    await expectPerClientBuckets(`http://127.0.0.1:${port}`)
  })

  it('standalone Bun server passes server.requestIP()', async () => {
    const server = await startWebuiHttpServer({
      port: 0,
      webuiDir: webuiDir(),
      secret: 'test-secret',
      password: PASSWORD,
      wsProtocol: 'ws',
      wsPort: 9100,
      getHealthCheck: () => ({ status: 'ok' }),
      logger,
      trustedProxies: ['127.0.0.1', '::1'],
    })
    cleanups.push(() => server.stop())
    await expectPerClientBuckets(`http://127.0.0.1:${server.port}`)
  })
})
