import { describe, expect, it, mock } from 'bun:test'
import type { CallbackServer } from '@craft-agent/shared/auth/callback-server'
import { createHostOAuth, guardedOpenExternal, parseSourceOAuthArgs } from '../oauth'

function callbackServer(): CallbackServer & { closed: number; resolve(query: Record<string, string>): void } {
  let resolvePromise!: (payload: { query: Record<string, string> }) => void
  const server = {
    closed: 0,
    url: 'http://127.0.0.1:6477',
    promise: new Promise<{ query: Record<string, string> }>(resolve => { resolvePromise = resolve }),
    close() { server.closed++ },
    expectState: mock((_state: string) => {}),
    resolve(query: Record<string, string>) { resolvePromise({ query }) },
  }
  return server
}

describe('parseSourceOAuthArgs', () => {
  it('accepts a request and drops unknown fields', () => {
    expect(parseSourceOAuthArgs({ sourceSlug: 'github', sessionId: 's', authRequestId: 'a', restart: true, extra: 'x' }))
      .toEqual({ sourceSlug: 'github', sessionId: 's', authRequestId: 'a', restart: true })
    expect(parseSourceOAuthArgs({ sourceSlug: 'github' })).toEqual({
      sourceSlug: 'github', sessionId: undefined, authRequestId: undefined, restart: undefined,
    })
  })

  it('rejects bad types', () => {
    for (const bad of [null, 'x', [], {}, { sourceSlug: '' }, { sourceSlug: 5 }, { sourceSlug: 's', sessionId: 5 },
      { sourceSlug: 's', authRequestId: {} }, { sourceSlug: 's', restart: 'yes' }]) {
      expect(() => parseSourceOAuthArgs(bad)).toThrow()
    }
  })
})

describe('guardedOpenExternal', () => {
  it('refuses a server-supplied auth URL with a dangerous scheme', async () => {
    const open = mock(async (_url: string) => {})
    const guarded = guardedOpenExternal(open)
    await expect(guarded('javascript:alert(1)')).rejects.toThrow()
    await expect(guarded('file:///etc/passwd')).rejects.toThrow()
    expect(open).not.toHaveBeenCalled()
    await guarded('https://accounts.example.com/authorize')
    expect(open).toHaveBeenCalledWith('https://accounts.example.com/authorize')
  })
})

describe('createHostOAuth', () => {
  function setup(invoke: (channel: string, ...args: any[]) => Promise<any>) {
    const servers: Array<ReturnType<typeof callbackServer>> = []
    const opened: string[] = []
    const abort = new AbortController()
    const oauth = createHostOAuth({
      invoke,
      openExternal: async (url) => { opened.push(url) },
      signal: abort.signal,
      createCallbackServer: async () => { const s = callbackServer(); servers.push(s); return s },
    })
    return { oauth, servers, opened, abort }
  }

  it('runs the source sign-in: callback server, oauth:start, browser, oauth:complete', async () => {
    const calls: Array<[string, unknown]> = []
    const { oauth, servers, opened } = setup(async (channel, arg) => {
      calls.push([channel, arg])
      if (channel === 'oauth:start') return { flowId: 'f1', state: 'st', authUrl: 'https://idp.example.com/auth', expiresInMs: 60_000 }
      if (channel === 'oauth:complete') return { success: true, email: 'a@example.com' }
      return {}
    })
    const pending = oauth.performSource({ sourceSlug: 'github' })
    await new Promise(r => setTimeout(r, 10))
    expect(opened).toEqual(['https://idp.example.com/auth'])
    servers[0].resolve({ code: 'abc', state: 'st' })
    expect(await pending).toEqual({ success: true, error: undefined, email: 'a@example.com' })
    expect(calls.map(c => c[0])).toEqual(['oauth:start', 'oauth:complete'])
    expect(servers[0].closed).toBe(1)
  })

  it('answers a malformed request with a failure instead of throwing, and starts nothing', async () => {
    const invoke = mock(async () => ({}))
    const { oauth, servers } = setup(invoke)
    expect(await oauth.performSource({ sourceSlug: 7 })).toEqual({ success: false, error: 'Invalid source' })
    expect(servers.length).toBe(0)
    expect(invoke).not.toHaveBeenCalled()
  })

  it('stops a running sign-in and closes its listener when the host is disposed', async () => {
    const calls: string[] = []
    const { oauth, servers, abort } = setup(async (channel) => {
      calls.push(channel)
      if (channel === 'oauth:start') return { flowId: 'f1', state: 'st', authUrl: 'https://idp.example.com/auth', expiresInMs: 60_000 }
      return {}
    })
    const pending = oauth.performSource({ sourceSlug: 'github' })
    await new Promise(r => setTimeout(r, 10))
    abort.abort()
    const result = await pending
    expect(result.success).toBe(false)
    expect(servers[0].closed).toBe(1)
    expect(calls).toContain('oauth:cancel')
  })

  it('validates the ChatGPT connection slug', async () => {
    const invoke = mock(async () => ({}))
    const { oauth, servers } = setup(invoke)
    expect(await oauth.startChatGpt(42)).toEqual({ success: false, error: 'Invalid connection' })
    expect(await oauth.startChatGpt('')).toEqual({ success: false, error: 'Invalid connection' })
    expect(servers.length).toBe(0)
  })

  it('stops a running ChatGPT sign-in and frees its fixed-port listener when the host is disposed', async () => {
    const { oauth, servers, abort } = setup(async (channel) => {
      if (channel === 'chatgpt:startOAuth') return { flowId: 'f1', state: 'st', authUrl: 'https://idp.example.com/auth' }
      return {}
    })
    const pending = oauth.startChatGpt('my-connection')
    await new Promise(r => setTimeout(r, 10))
    expect(servers[0].closed).toBe(0)
    abort.abort()
    const result = await pending
    expect(result.success).toBe(false)
    expect(servers[0].closed).toBe(1)
  })

  it('Claude sign-in asks the server for the URL and opens it here', async () => {
    const { oauth, opened } = setup(async () => ({ success: true, authUrl: 'https://claude.example.com/oauth' }))
    expect(await oauth.startClaude()).toEqual({ success: true, authUrl: 'https://claude.example.com/oauth' })
    expect(opened).toEqual(['https://claude.example.com/oauth'])
  })

  it('Claude sign-in reports a server error as a result', async () => {
    const { oauth, opened } = setup(async () => { throw new Error('server down') })
    expect(await oauth.startClaude()).toEqual({ success: false, error: 'server down' })
    expect(opened).toEqual([])
  })

  it('Claude sign-in does not open a dangerous URL from the server', async () => {
    const { oauth, opened } = setup(async () => ({ success: true, authUrl: 'javascript:alert(1)' }))
    const result = await oauth.startClaude()
    expect(result.success).toBe(false)
    expect(opened).toEqual([])
  })
})
