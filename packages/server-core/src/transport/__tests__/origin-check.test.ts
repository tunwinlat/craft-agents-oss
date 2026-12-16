/**
 * Origin enforcement for cookie-authenticated WebSocket upgrades (CSWSH, fork issue #15).
 *
 * A connection authenticated only by the Web UI session cookie must come from the
 * browser-facing origin (X-Forwarded-Host, else Host) or CRAFT_WEBUI_ALLOWED_ORIGINS.
 * Bearer-token connections are not Origin-checked.
 */

import { describe, it, expect, afterEach } from 'bun:test'
import WebSocket from 'ws'
import { WsRpcServer } from '../server'
import { checkUpgradeOrigin, normalizeOrigin, parseAllowedOrigins, type UpgradeRequestInfo } from '../origin'
import { PROTOCOL_VERSION } from '@craft-agent/shared/protocol'

const TEST_TOKEN = 'test-token-with-enough-entropy-to-pass'
const GOOD_COOKIE = 'craft_session=valid-session'

function info(overrides: Partial<UpgradeRequestInfo>): UpgradeRequestInfo {
  return {
    cookie: GOOD_COOKIE,
    origin: null,
    host: null,
    forwardedHost: null,
    forwardedProto: null,
    forwarded: null,
    encrypted: false,
    ...overrides,
  }
}

describe('checkUpgradeOrigin', () => {
  it('accepts the same origin on a direct connection', () => {
    expect(checkUpgradeOrigin(info({ origin: 'http://127.0.0.1:9100', host: '127.0.0.1:9100' }), []).allowed).toBe(true)
  })

  it('compares hosts case-insensitively and ignores explicit default ports', () => {
    expect(checkUpgradeOrigin(info({ origin: 'https://Craft.Example.ts.net', host: 'craft.example.ts.net:443', encrypted: true }), []).allowed).toBe(true)
    expect(checkUpgradeOrigin(info({ origin: 'https://craft.example.ts.net:443', host: 'CRAFT.example.ts.net' }), []).allowed).toBe(true)
  })

  it('uses X-Forwarded-Host when a proxy rewrites Host', () => {
    const req = info({
      origin: 'https://craft.example.ts.net',
      host: '127.0.0.1:9100',
      forwardedHost: 'craft.example.ts.net',
      forwardedProto: 'https',
    })
    expect(checkUpgradeOrigin(req, [])).toEqual({ allowed: true, reason: 'same-origin' })
  })

  it('accepts a proxy that preserves Host and sends no forwarded headers', () => {
    const req = info({ origin: 'https://craft.example.ts.net', host: 'craft.example.ts.net' })
    expect(checkUpgradeOrigin(req, []).allowed).toBe(true)
  })

  it('honours RFC 7239 Forwarded host/proto', () => {
    const req = info({ origin: 'https://craft.example', host: '127.0.0.1:9100', forwarded: 'for=10.0.0.1;host=craft.example;proto=https' })
    expect(checkUpgradeOrigin(req, []).allowed).toBe(true)
  })

  it('reads Forwarded parameters only at a parameter boundary', () => {
    // A quoted for= value must not inject a host.
    const injected = info({ origin: 'https://evil.example', host: 'craft.example', forwarded: 'for="_host=evil.example";proto=https' })
    expect(checkUpgradeOrigin(injected, [])).toMatchObject({ allowed: false, expectedHost: 'craft.example' })
    const suffix = info({ origin: 'https://evil.example', host: 'craft.example', forwarded: 'myhost=evil.example' })
    expect(checkUpgradeOrigin(suffix, []).allowed).toBe(false)
    // Quoted and multi-element values still work.
    const quoted = info({ origin: 'https://craft.example:8443', host: '127.0.0.1:9100', forwarded: 'for=10.0.0.1;host="craft.example:8443";proto=https, for=10.0.0.2' })
    expect(checkUpgradeOrigin(quoted, []).allowed).toBe(true)
  })

  it('rejects a sibling subdomain', () => {
    const req = info({ origin: 'https://evil.example.ts.net', host: '127.0.0.1:9100', forwardedHost: 'craft.example.ts.net' })
    expect(checkUpgradeOrigin(req, [])).toMatchObject({ allowed: false, reason: 'origin-mismatch', expectedHost: 'craft.example.ts.net' })
  })

  it('rejects another port on the same host', () => {
    expect(checkUpgradeOrigin(info({ origin: 'http://127.0.0.1:8080', host: '127.0.0.1:9100' }), []).allowed).toBe(false)
    expect(checkUpgradeOrigin(info({ origin: 'https://craft.example:8443', host: 'craft.example' }), []).allowed).toBe(false)
  })

  it('rejects a scheme mismatch when the browser-facing scheme is known', () => {
    expect(checkUpgradeOrigin(info({ origin: 'http://craft.example', host: 'craft.example', forwardedProto: 'https' }), []).allowed).toBe(false)
    expect(checkUpgradeOrigin(info({ origin: 'http://craft.example:9100', host: 'craft.example:9100', encrypted: true }), []).allowed).toBe(false)
  })

  it('rejects a missing, null or non-http origin', () => {
    expect(checkUpgradeOrigin(info({ origin: null, host: 'craft.example' }), [])).toMatchObject({ allowed: false, reason: 'missing-origin' })
    expect(checkUpgradeOrigin(info({ origin: 'null', host: 'craft.example' }), [])).toMatchObject({ allowed: false, reason: 'missing-origin' })
    expect(checkUpgradeOrigin(info({ origin: 'file://', host: 'craft.example' }), []).allowed).toBe(false)
  })

  it('accepts an allowlisted origin that differs from the host', () => {
    const allowed = parseAllowedOrigins('https://app.example.com, http://localhost:5175')
    expect(checkUpgradeOrigin(info({ origin: 'https://app.example.com', host: 'ws.example.com' }), allowed)).toEqual({ allowed: true, reason: 'allowlisted' })
    expect(checkUpgradeOrigin(info({ origin: 'http://localhost:5175', host: '127.0.0.1:9100' }), allowed).allowed).toBe(true)
    expect(checkUpgradeOrigin(info({ origin: 'https://other.example.com', host: 'ws.example.com' }), allowed).allowed).toBe(false)
  })
})

describe('parseAllowedOrigins / normalizeOrigin', () => {
  it('normalises case, default ports and trailing slashes, and drops blanks and duplicates', () => {
    expect(parseAllowedOrigins(' HTTPS://App.Example.com:443/ ,, https://app.example.com,http://LOCALHOST:5175')).toEqual([
      'https://app.example.com',
      'http://localhost:5175',
    ])
    expect(parseAllowedOrigins(undefined)).toEqual([])
    expect(parseAllowedOrigins('')).toEqual([])
  })

  it('rejects entries that are not origins', () => {
    expect(() => parseAllowedOrigins('app.example.com')).toThrow()
    expect(() => parseAllowedOrigins('https://app.example.com/path')).toThrow()
    expect(() => parseAllowedOrigins('*')).toThrow()
    expect(() => parseAllowedOrigins('https://*.example.com')).toThrow(/wildcard/)
    expect(() => parseAllowedOrigins('https://app.example.com,https://*')).toThrow(/wildcard/)
    expect(() => parseAllowedOrigins('null')).toThrow()
  })

  it('normalizeOrigin returns null for opaque origins', () => {
    expect(normalizeOrigin('null')).toBeNull()
    expect(normalizeOrigin('')).toBeNull()
    expect(normalizeOrigin('https://a.example:8443')).toBe('https://a.example:8443')
  })
})

// ---------------------------------------------------------------------------
// Real server
// ---------------------------------------------------------------------------

interface AttemptResult {
  connected: boolean
  closeCode: number | null
  error: { code?: string; message?: string } | null
}

function attempt(url: string, opts: { headers?: Record<string, string>; token?: string }): Promise<AttemptResult> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers: opts.headers })
    let error: AttemptResult['error'] = null
    let settled = false
    const done = (result: AttemptResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }
    const timer = setTimeout(() => {
      ws.terminate()
      done({ connected: false, closeCode: null, error })
    }, 5_000)
    ws.on('open', () => {
      ws.send(JSON.stringify({
        id: crypto.randomUUID(),
        type: 'handshake',
        protocolVersion: PROTOCOL_VERSION,
        ...(opts.token ? { token: opts.token } : {}),
      }))
    })
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString())
      if (msg.type === 'handshake_ack') {
        // Resolve first: Bun's ws shim emits 'close' synchronously from close().
        done({ connected: true, closeCode: null, error: null })
        ws.close()
      } else if (msg.type === 'error') {
        error = msg.error
      }
    })
    ws.on('close', (code) => done({ connected: false, closeCode: code, error }))
    ws.on('error', () => { /* close follows */ })
  })
}

describe('WsRpcServer cookie-auth Origin enforcement', () => {
  let server: WsRpcServer | null = null

  afterEach(() => {
    server?.close()
    server = null
  })

  async function start(allowedOrigins?: string[]): Promise<{ url: string; host: string }> {
    server = new WsRpcServer({
      host: '127.0.0.1',
      port: 0,
      requireAuth: true,
      validateToken: async (t) => t === TEST_TOKEN,
      validateSessionCookie: async (cookie) => cookie === GOOD_COOKIE,
      allowedOrigins,
      serverId: 'test',
    })
    await server.listen()
    const host = `127.0.0.1:${server.port}`
    return { url: `ws://${host}`, host }
  }

  it('accepts a same-origin cookie connection', async () => {
    const { url, host } = await start()
    const result = await attempt(url, { headers: { Cookie: GOOD_COOKIE, Origin: `http://${host}` } })
    expect(result.connected).toBe(true)
  })

  it('accepts a cookie connection behind a proxy that sets X-Forwarded-Host', async () => {
    const { url } = await start()
    const result = await attempt(url, {
      headers: {
        Cookie: GOOD_COOKIE,
        Origin: 'https://craft.example.ts.net',
        'X-Forwarded-Host': 'craft.example.ts.net',
        'X-Forwarded-Proto': 'https',
      },
    })
    expect(result.connected).toBe(true)
  })

  it('rejects a sibling-subdomain origin with 4003', async () => {
    const { url } = await start()
    const result = await attempt(url, {
      headers: {
        Cookie: GOOD_COOKIE,
        Origin: 'https://evil.example.ts.net',
        'X-Forwarded-Host': 'craft.example.ts.net',
      },
    })
    expect(result).toMatchObject({ connected: false, closeCode: 4003, error: { code: 'AUTH_FAILED' } })
    expect(server!.getConnectedClientCount()).toBe(0)
  })

  it('rejects a different-port origin on the same host with 4003', async () => {
    const { url } = await start()
    const result = await attempt(url, { headers: { Cookie: GOOD_COOKIE, Origin: 'http://127.0.0.1:1' } })
    expect(result).toMatchObject({ connected: false, closeCode: 4003 })
  })

  it('rejects a cookie connection without an Origin with 4003', async () => {
    const { url } = await start()
    const result = await attempt(url, { headers: { Cookie: GOOD_COOKIE } })
    expect(result).toMatchObject({ connected: false, closeCode: 4003 })
  })

  it('accepts an allowlisted cross-origin cookie connection', async () => {
    const { url } = await start(['http://localhost:5175'])
    const result = await attempt(url, { headers: { Cookie: GOOD_COOKIE, Origin: 'http://localhost:5175' } })
    expect(result.connected).toBe(true)
  })

  it('still rejects an invalid cookie with 4005 regardless of Origin', async () => {
    const { url, host } = await start()
    const result = await attempt(url, { headers: { Cookie: 'craft_session=forged', Origin: `http://${host}` } })
    expect(result).toMatchObject({ connected: false, closeCode: 4005 })
  })

  it('Origin-checks a cookie that authenticates after an invalid token', async () => {
    const { url, host } = await start()
    const foreign = await attempt(url, {
      token: 'wrong-token',
      headers: { Cookie: GOOD_COOKIE, Origin: 'https://evil.example.ts.net' },
    })
    expect(foreign).toMatchObject({ connected: false, closeCode: 4003, error: { code: 'AUTH_FAILED' } })
    const sameOrigin = await attempt(url, {
      token: 'wrong-token',
      headers: { Cookie: GOOD_COOKIE, Origin: `http://${host}` },
    })
    expect(sameOrigin.connected).toBe(true)
  })

  it('tells handlers whether the client authenticated by cookie (Web UI) or token', async () => {
    const { url, host } = await start()
    server!.handle('test:auth-kind', async (ctx) => ctx.authenticatedByCookie)

    const ask = (opts: { headers?: Record<string, string>; token?: string }) => new Promise<unknown>((resolve, reject) => {
      const ws = new WebSocket(url, { headers: opts.headers })
      const timer = setTimeout(() => { ws.terminate(); reject(new Error('timeout')) }, 5_000)
      ws.on('open', () => ws.send(JSON.stringify({
        id: crypto.randomUUID(), type: 'handshake', protocolVersion: PROTOCOL_VERSION,
        ...(opts.token ? { token: opts.token } : {}),
      })))
      ws.on('message', (data) => {
        const msg = JSON.parse(data.toString())
        if (msg.type === 'handshake_ack') {
          ws.send(JSON.stringify({ id: crypto.randomUUID(), type: 'request', channel: 'test:auth-kind' }))
        } else if (msg.type === 'response') {
          clearTimeout(timer)
          resolve(msg.result)
          ws.close()
        }
      })
      ws.on('error', reject)
    })

    expect(await ask({ headers: { Cookie: GOOD_COOKIE, Origin: `http://${host}` } })).toBe(true)
    expect(await ask({ token: TEST_TOKEN })).toBe(false)
    // A valid token wins over a cookie on the same connection
    expect(await ask({ token: TEST_TOKEN, headers: { Cookie: GOOD_COOKIE, Origin: `http://${host}` } })).toBe(false)
  })

  it('does not require an Origin for bearer-token clients', async () => {
    const { url } = await start()
    expect((await attempt(url, { token: TEST_TOKEN })).connected).toBe(true)
    // A valid token wins even when a cookie and a foreign Origin are present.
    const withForeignOrigin = await attempt(url, {
      token: TEST_TOKEN,
      headers: { Cookie: GOOD_COOKIE, Origin: 'https://evil.example' },
    })
    expect(withForeignOrigin.connected).toBe(true)
  })
})
