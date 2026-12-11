import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
    const flow = await start.json() as { id: string; userCode: string }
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

test('only the rebuilt opt-in app is advertised, and chat waits for native sign-in', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'craft-native-web-pilot-test-'))
  const page = join(dir, 'native-codex.html')
  await Bun.write(page, '<title>Built native beta</title>')
  const rpc = fakeRuntime()
  let starts = 0
  const pilot = createNativeCodexPilot({
    publicOrigin: origin, builtPage: page, openClient: async () => rpc,
    openTurn: async () => {
      starts++
      return { threadId: 'owned-root', async run() { return { status: 'completed' } }, close() {} }
    },
  })
  const options = { webuiDir: dir, secret, wsProtocol: 'wss' as const, wsPort: 443,
    logger: console as any, getHealthCheck: () => ({ status: 'ok' }), secureCookies: true }
  const web = createWebuiHandler({ ...options, nativeCodexPilot: pilot })
  const disabled = createWebuiHandler(options)
  try {
    const app = `${origin}/native-codex.html`
    const absentCookie = await web.fetch(new Request(app))
    expect(absentCookie.status).toBe(302)
    expect(absentCookie.headers.get('location')).toBe('/login?next=/native-codex.html')
    const auth = await web.fetch(new Request(`${origin}/api/auth`, { method: 'POST', body: JSON.stringify({ password: secret }) }))
    const cookie = auth.headers.get('set-cookie')!.split(';')[0]!
    const h = { cookie, origin, 'content-type': 'application/json' }
    expect(await (await web.fetch(new Request(app, { headers: h }))).text()).toContain('Built native beta')
    expect((await web.fetch(new Request(`${origin}/codex-pilot`, { headers: h }))).headers.get('location')).toBe('/native-codex.html')
    const config = new Request(`${origin}/api/config`, { headers: h })
    const normalConfig = await (await web.fetch(config)).json() as { nativeCodexPilot?: boolean }
    const disabledConfig = await (await disabled.fetch(config)).json() as { nativeCodexPilot?: boolean }
    expect(normalConfig.nativeCodexPilot).toBe(true)
    expect(disabledConfig.nativeCodexPilot).toBeUndefined()
    expect((await disabled.fetch(new Request(app, { headers: h }))).status).toBe(404)
    const start = () => web.fetch(new Request(`${origin}/api/codex-pilot`, {
      method: 'POST', headers: h, body: JSON.stringify({ action: 'chat-start', text: 'Summarize a synthetic fixture' }),
    }))
    expect((await start()).status).toBe(409)
    expect(starts).toBe(0)
    rpc.complete()
    expect((await start()).status).toBe(200)
    expect(starts).toBe(1)
  } finally {
    web.dispose()
    disabled.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})
