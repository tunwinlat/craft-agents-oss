import { expect, test } from 'bun:test'
import { createWebuiHandler } from '../http-server'
import { createNativeCodexPilot } from '../native-codex-pilot'

const origin = 'https://staging.example.test:9443'
const secret = 'staging-only-test-authentication-token-123456'

function fakeRuntime() {
  const listeners = new Set<(method: string, data: unknown) => void>()
  let connected = false
  return {
    calls: [] as string[],
    async request(method: string, params?: object) {
      this.calls.push(method)
      if (method === 'account/read') return { account: connected ? { type: 'chatgpt', planType: 'plus', email: 'private-address@example.test' } : null }
      if (method === 'account/login/start') {
        expect(params).toEqual({ type: 'chatgptDeviceCode' })
        return { type: 'chatgptDeviceCode', loginId: 'server-native-id', verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'TEST-456' }
      }
      if (method === 'account/logout') { connected = false; return {} }
      return {}
    },
    onNotification(fn: (method: string, data: unknown) => void) {
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    },
    complete() {
      connected = true
      for (const fn of listeners) fn('account/login/completed', { loginId: 'server-native-id', success: true })
    },
    close() {},
  }
}

test('pilot login requires Craft auth and same-origin POSTs; only the starter receives the code', async () => {
  const rpc = fakeRuntime()
  const pilot = createNativeCodexPilot({ publicOrigin: origin, openClient: async () => rpc })
  const web = createWebuiHandler({ webuiDir: '/unused', secret, wsProtocol: 'wss', wsPort: 443,
    logger: console as any, getHealthCheck: () => ({ status: 'ok' }), nativeCodexPilot: pilot, secureCookies: true })
  try {
    const pagePath = `${origin}/codex-pilot`
    expect((await web.fetch(new Request(pagePath, { headers: { accept: 'text/html' } }))).headers.get('location')).toBe('/login')
    const auth = await web.fetch(new Request(`${origin}/api/auth`, { method: 'POST', body: JSON.stringify({ password: secret }) }))
    expect(auth.status).toBe(200)
    const cookie = auth.headers.get('set-cookie')!.split(';')[0]!
    const page = await web.fetch(new Request(pagePath, { headers: { cookie } }))
    const html = await page.text()
    expect(html).toContain('Sign in with ChatGPT')
    expect(html).toContain('<dialog id="device-dialog" aria-labelledby="dialog-title"')
    expect(html).toContain('Preview sign-in')
    expect(html).not.toContain('TEST-456')
    expect(page.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
    const post = (body: object, from = origin, authenticated = true) => web.fetch(new Request(`${origin}/api/codex-pilot`, {
      method: 'POST', headers: { origin: from, 'content-type': 'application/json', ...(authenticated ? { cookie } : {}) }, body: JSON.stringify(body),
    }))
    expect((await post({ action: 'start' }, origin, false)).status).toBe(401)
    expect((await post({ action: 'start' }, 'https://other.example')).status).toBe(403)
    expect(rpc.calls).toEqual([])
    const start = await post({ action: 'start' })
    expect(start.headers.get('cache-control')).toBe('no-store')
    const flow = await start.json()
    expect(flow.userCode).toBe('TEST-456')
    expect(flow.id).not.toBe('server-native-id')
    expect((await post({ action: 'start' })).status).toBe(409)
    expect((await post({ action: 'status', id: 'server-native-id' })).status).toBe(404)
    expect(await (await post({ action: 'status', id: flow.id })).json()).toEqual({ status: 'waiting' })
    rpc.complete()
    await Promise.resolve()
    expect(await (await post({ action: 'status', id: flow.id })).json()).toEqual({ status: 'connected', account: { plan: 'plus', workspace: null } })
    expect(await (await post({ action: 'disconnect' })).json()).toEqual({ account: null })
  } finally { web.dispose() }
})
