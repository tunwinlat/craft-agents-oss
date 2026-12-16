import { describe, expect, it } from 'bun:test'
import { request } from 'node:http'
import { createCallbackServer, type CallbackServer } from '@craft-agent/shared/auth/callback-server'
import { runLoopbackChatGptOAuth, runLoopbackSourceOAuth, type LoopbackSignInDeps } from '../loopback-sign-in'
import { SIGN_IN_RESTARTED, SIGN_IN_TIMED_OUT } from '../source-oauth'

const STATE = 'flow-state-0123456789abcdef0123456789abcdef'

/** A browser hitting the loopback listener; resolves with the HTTP status (0 if refused). */
function browserHit(url: string): Promise<number> {
  return new Promise((resolve) => {
    const req = request(url, { agent: false }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode ?? 0)) })
    req.on('error', () => resolve(0))
    req.end()
  })
}

/**
 * Fake server RPC + browser. `browse(callbackBase)` runs when the app opens the browser and
 * plays whatever requests the test wants against the listener.
 */
function harness(opts: {
  startResult: (callbackUrl?: string) => Record<string, unknown>
  browse: (callbackBase: string) => Promise<void>
}) {
  const calls: Array<{ channel: string; args: any[] }> = []
  let callbackBase = ''
  let server: CallbackServer | null = null
  const deps: LoopbackSignInDeps = {
    invoke: async (channel, ...args) => {
      calls.push({ channel, args })
      if (channel === 'oauth:start') return opts.startResult(args[0].callbackUrl)
      if (channel === 'chatgpt:startOAuth') return opts.startResult()
      if (channel === 'oauth:complete' || channel === 'chatgpt:completeOAuth') return { success: true }
      return undefined
    },
    openExternal: async () => { await opts.browse(callbackBase) },
    // Real loopback listener; ignore ChatGPT's fixed port so tests don't need port 1455
    createCallbackServer: async (o) => {
      server = await createCallbackServer({ ...o, port: undefined })
      callbackBase = server.url
      return server
    },
  }
  return { deps, calls, listenerUrl: () => server?.url ?? '' }
}

const sourceStart = () => ({ authUrl: 'https://provider.example/authorize', state: STATE, flowId: 'flow-1', expiresInMs: 300 })
const channels = (calls: Array<{ channel: string }>) => calls.map((c) => c.channel)

describe('runLoopbackSourceOAuth', () => {
  it('forwards the code and the state the browser returned (happy path)', async () => {
    const { deps, calls } = harness({
      startResult: sourceStart,
      browse: async (base) => { void browserHit(`${base}/callback?code=good-code&state=${STATE}`) },
    })
    const result = await runLoopbackSourceOAuth(deps, { sourceSlug: 'gmail' }, new AbortController().signal)
    expect(result.success).toBe(true)
    const complete = calls.find((c) => c.channel === 'oauth:complete')!
    expect(complete.args[0]).toEqual({ flowId: 'flow-1', code: 'good-code', state: STATE })
  })

  it('ignores a forged callback and completes with the real one', async () => {
    const { deps, calls } = harness({
      startResult: sourceStart,
      browse: async (base) => {
        expect(await browserHit(`${base}/callback?code=attacker-code&state=attacker-state`)).toBe(400)
        expect(await browserHit(`${base}/callback?code=attacker-code`)).toBe(400)
        expect(await browserHit(`${base}/callback?error=access_denied&state=attacker-state`)).toBe(400)
        void browserHit(`${base}/callback?code=good-code&state=${STATE}`)
      },
    })
    const result = await runLoopbackSourceOAuth(deps, { sourceSlug: 'gmail' }, new AbortController().signal)
    expect(result.success).toBe(true)
    const completes = calls.filter((c) => c.channel === 'oauth:complete')
    expect(completes).toHaveLength(1)
    expect(completes[0]!.args[0].code).toBe('good-code')
    expect(channels(calls)).not.toContain('oauth:cancel')
  })

  it('never sends a code when only mismatched or missing state arrives; times out and cancels', async () => {
    const { deps, calls } = harness({
      startResult: sourceStart,
      browse: async (base) => {
        await browserHit(`${base}/callback?code=attacker-code&state=attacker-state`)
        await browserHit(`${base}/callback?code=attacker-code`)
      },
    })
    const result = await runLoopbackSourceOAuth(deps, { sourceSlug: 'gmail' }, new AbortController().signal)
    expect(result).toEqual(SIGN_IN_TIMED_OUT)
    expect(channels(calls)).not.toContain('oauth:complete')
    expect(calls.find((c) => c.channel === 'oauth:cancel')!.args[0]).toMatchObject({ flowId: 'flow-1', state: STATE })
  })

  it("reports the provider's error= when the state matches, without completing", async () => {
    const { deps, calls } = harness({
      startResult: sourceStart,
      browse: async (base) => { void browserHit(`${base}/callback?error=access_denied&error_description=User+denied&state=${STATE}`) },
    })
    const result = await runLoopbackSourceOAuth(deps, { sourceSlug: 'gmail' }, new AbortController().signal)
    expect(result).toEqual({ success: false, error: 'User denied' })
    expect(channels(calls)).not.toContain('oauth:complete')
    expect(calls.find((c) => c.channel === 'oauth:cancel')!.args[0]).toMatchObject({ error: 'User denied' })
  })

  it('closes the listener when the sign-in ends (no replay possible)', async () => {
    const h = harness({
      startResult: sourceStart,
      browse: async (base) => { void browserHit(`${base}/callback?code=good-code&state=${STATE}`) },
    })
    await runLoopbackSourceOAuth(h.deps, { sourceSlug: 'gmail' }, new AbortController().signal)
    expect(await browserHit(`${h.listenerUrl()}/callback?code=replayed&state=${STATE}`)).toBe(0)
    expect(h.calls.filter((c) => c.channel === 'oauth:complete')).toHaveLength(1)
  })
})

describe('runLoopbackChatGptOAuth', () => {
  const chatgptStart = () => ({ authUrl: 'https://auth.example/authorize', state: STATE, flowId: 'cg-1' })

  it('forwards the code and the returned state (happy path)', async () => {
    const { deps, calls } = harness({
      startResult: chatgptStart,
      browse: async (base) => { void browserHit(`${base}/auth/callback?code=good-code&state=${STATE}`) },
    })
    const result = await runLoopbackChatGptOAuth(deps, 'chatgpt')
    expect(result.success).toBe(true)
    expect(calls.find((c) => c.channel === 'chatgpt:completeOAuth')!.args[0]).toEqual({ flowId: 'cg-1', code: 'good-code', state: STATE })
  })

  it('ignores forged callbacks, times out, cancels and frees the port', async () => {
    const h = harness({
      startResult: chatgptStart,
      browse: async (base) => {
        expect(await browserHit(`${base}/auth/callback?code=attacker-code&state=attacker-state`)).toBe(400)
        expect(await browserHit(`${base}/auth/callback?error=access_denied`)).toBe(400)
      },
    })
    const result = await runLoopbackChatGptOAuth(h.deps, 'chatgpt', { timeoutMs: 200 })
    expect(result).toEqual(SIGN_IN_TIMED_OUT)
    expect(channels(h.calls)).not.toContain('chatgpt:completeOAuth')
    expect(h.calls.find((c) => c.channel === 'chatgpt:cancelOAuth')!.args[0]).toEqual({ state: STATE })
    // Listener closed after the deadline
    expect(await browserHit(`${h.listenerUrl()}/auth/callback?code=late&state=${STATE}`)).toBe(0)
  })
  it('stops waiting, cancels and frees the port when its signal aborts (the window went away)', async () => {
    const controller = new AbortController()
    const h = harness({ startResult: chatgptStart, browse: async () => { setTimeout(() => controller.abort(), 20) } })
    const result = await runLoopbackChatGptOAuth(h.deps, 'chatgpt', { timeoutMs: 60_000, signal: controller.signal })
    expect(result).toEqual(SIGN_IN_RESTARTED)
    expect(channels(h.calls)).not.toContain('chatgpt:completeOAuth')
    expect(h.calls.find((c) => c.channel === 'chatgpt:cancelOAuth')!.args[0]).toEqual({ state: STATE })
    expect(await browserHit(`${h.listenerUrl()}/auth/callback?code=late&state=${STATE}`)).toBe(0)
  })
})
