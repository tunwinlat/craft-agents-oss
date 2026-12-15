import { afterEach, describe, expect, it } from 'bun:test'
import { request } from 'node:http'
import {
  createCallbackServer,
  createCallbackStateVerifier,
  type CallbackPayload,
  type CallbackServer,
} from '../callback-server'
import { CALLBACK_PAGE_HEADERS } from '../callback-page'

const STATE = 'state-sent-to-provider-0123456789abcdef'

let server: CallbackServer | null = null

afterEach(() => {
  server?.close()
  server = null
})

/** Resolves to the payload, or 'pending' if the server is still waiting after a short delay. */
async function settled(promise: Promise<CallbackPayload>, ms = 50): Promise<CallbackPayload | 'pending'> {
  return Promise.race([promise, new Promise<'pending'>((r) => setTimeout(() => r('pending'), ms))])
}

// node:http rather than fetch: other test files in this directory replace globalThis.fetch
function hit(path: string): Promise<{ status: number; body: string; headers: import('node:http').IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = request(`${server!.url}${path}`, { agent: false }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { body += chunk })
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }))
    })
    req.on('error', reject)
    req.end()
  })
}

describe('createCallbackStateVerifier', () => {
  it('refuses everything until a state is expected', () => {
    const v = createCallbackStateVerifier()
    expect(v.check(STATE)).toBe('not-ready')
  })

  it('accepts the matching state once, then treats it as a replay', () => {
    const v = createCallbackStateVerifier()
    v.expect(STATE)
    expect(v.check(STATE)).toBe('ok')
    expect(v.check(STATE)).toBe('replayed')
  })

  it('refuses a missing or empty state', () => {
    const v = createCallbackStateVerifier()
    v.expect(STATE)
    expect(v.check(undefined)).toBe('missing')
    expect(v.check('')).toBe('missing')
  })

  it('refuses a different state, including prefixes and other lengths', () => {
    const v = createCallbackStateVerifier()
    v.expect(STATE)
    expect(v.check('attacker-state')).toBe('mismatch')
    expect(v.check(STATE.slice(0, -1))).toBe('mismatch')
    expect(v.check(`${STATE}x`)).toBe('mismatch')
    // A refused attempt doesn't use up the real one
    expect(v.check(STATE)).toBe('ok')
  })

  it('rejects an empty expected state', () => {
    expect(() => createCallbackStateVerifier().expect('')).toThrow()
  })
})

describe('createCallbackServer with requireState', () => {
  it('accepts the callback carrying the expected state (happy path)', async () => {
    server = await createCallbackServer({ appType: 'electron', requireState: true })
    server.expectState(STATE)
    const res = await hit(`/callback?code=good-code&state=${STATE}`)
    expect(res.status).toBe(200)
    expect(res.body).toContain('Authorization successful')
    const payload = await settled(server.promise)
    expect(payload).not.toBe('pending')
    expect((payload as CallbackPayload).query.code).toBe('good-code')
  })

  it('refuses a mismatched state with an error page and keeps waiting for the real callback', async () => {
    server = await createCallbackServer({ appType: 'electron', requireState: true })
    server.expectState(STATE)
    const forged = await hit('/callback?code=attacker-code&state=attacker-state')
    expect(forged.status).toBe(400)
    expect(forged.body).toContain('Sign-in Response Rejected')
    expect(forged.body).toContain('match the sign-in in progress')
    expect(forged.body).not.toContain('Authorization successful')
    // The refusal page is served like every callback page: strict CSP, nosniff, no-store, no-referrer
    expect(forged.headers['content-security-policy']).toBe(CALLBACK_PAGE_HEADERS['Content-Security-Policy'])
    expect(forged.headers['content-security-policy']).toContain("default-src 'none'")
    expect(forged.headers['x-content-type-options']).toBe('nosniff')
    expect(forged.headers['cache-control']).toBe('no-store')
    expect(forged.headers['referrer-policy']).toBe('no-referrer')
    expect(await settled(server.promise)).toBe('pending')

    // The provider's real redirect still completes the sign-in, with the real code
    const real = await hit(`/callback?code=good-code&state=${STATE}`)
    expect(real.status).toBe(200)
    const payload = (await settled(server.promise)) as CallbackPayload
    expect(payload.query.code).toBe('good-code')
  })

  it('refuses a callback with no state', async () => {
    server = await createCallbackServer({ appType: 'electron', requireState: true })
    server.expectState(STATE)
    const res = await hit('/callback?code=attacker-code')
    expect(res.status).toBe(400)
    expect(res.body).toContain('no state parameter')
    expect(await settled(server.promise)).toBe('pending')
  })

  it('refuses callbacks that arrive before the expected state is set', async () => {
    server = await createCallbackServer({ appType: 'electron', requireState: true })
    const res = await hit(`/callback?code=attacker-code&state=${STATE}`)
    expect(res.status).toBe(400)
    expect(res.body).toContain('no sign-in is waiting')
    expect(await settled(server.promise)).toBe('pending')
  })

  it('does not accept a replay after a successful callback', async () => {
    server = await createCallbackServer({ appType: 'electron', requireState: true })
    server.expectState(STATE)
    await hit(`/callback?code=good-code&state=${STATE}`)
    const first = (await settled(server.promise)) as CallbackPayload
    expect(first.query.code).toBe('good-code')

    // The listener is gone after success; if a request still got through it would be refused.
    const replay = await hit(`/callback?code=replayed-code&state=${STATE}`).catch(() => null)
    if (replay) expect(replay.status).toBe(400)
    expect(((await server.promise) as CallbackPayload).query.code).toBe('good-code')
  })

  it("passes the provider's error= through when the state matches", async () => {
    server = await createCallbackServer({ appType: 'electron', requireState: true })
    server.expectState(STATE)
    const res = await hit(`/callback?error=access_denied&error_description=User+denied&state=${STATE}`)
    expect(res.status).toBe(200)
    expect(res.body).toContain('Authorization failed: User denied')
    const payload = (await settled(server.promise)) as CallbackPayload
    expect(payload.query.error).toBe('access_denied')
    expect(payload.query.code).toBeUndefined()
  })

  it('refuses an error= callback without the right state, so it cannot cancel the sign-in', async () => {
    server = await createCallbackServer({ appType: 'electron', requireState: true })
    server.expectState(STATE)
    const res = await hit('/callback?error=access_denied&state=attacker-state')
    expect(res.status).toBe(400)
    expect(await settled(server.promise)).toBe('pending')
  })

  it('keeps listening after a request to an unknown path', async () => {
    server = await createCallbackServer({ appType: 'electron', requireState: true })
    server.expectState(STATE)
    expect((await hit('/favicon.ico')).status).toBe(404)
    expect((await hit(`/callback?code=good-code&state=${STATE}`)).status).toBe(200)
    expect(((await settled(server.promise)) as CallbackPayload).query.code).toBe('good-code')
  })

  it('keeps ignoring forged callbacks however many arrive (only the deadline ends the wait)', async () => {
    server = await createCallbackServer({ appType: 'electron', requireState: true })
    server.expectState(STATE)
    for (let i = 0; i < 50; i++) {
      expect((await hit(`/callback?code=x&state=wrong-${i}`)).status).toBe(400)
    }
    expect(await settled(server.promise)).toBe('pending')
    expect((await hit(`/callback?code=good-code&state=${STATE}`)).status).toBe(200)
    expect(((await settled(server.promise)) as CallbackPayload).query.code).toBe('good-code')
  })

  it('requires the state by default', async () => {
    server = await createCallbackServer({ appType: 'electron' })
    server.expectState(STATE)
    expect((await hit('/callback?code=attacker-code&state=attacker-state')).status).toBe(400)
    expect(await settled(server.promise)).toBe('pending')
  })

  it('only listens on loopback', async () => {
    server = await createCallbackServer({ appType: 'electron', requireState: true })
    expect(new URL(server.url).hostname).toBe('localhost')
  })
})

describe('createCallbackServer with requireState: false (flows without state)', () => {
  it('resolves with the first callback, whatever its state', async () => {
    server = await createCallbackServer({ appType: 'terminal', requireState: false })
    const res = await hit('/callback?code=c&state=anything')
    expect(res.status).toBe(200)
    const payload = (await settled(server.promise)) as CallbackPayload
    expect(payload.query.state).toBe('anything')
  })
})
