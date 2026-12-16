import { afterEach, describe, expect, it } from 'bun:test'
import { OAuthFlowStore, SlackSignInUnavailableError, SLACK_SIGN_IN_UNAVAILABLE_MESSAGE, type PreparedOAuthFlow } from '@craft-agent/shared/auth'
import { SourceCredentialManager, type LoadedSource } from '@craft-agent/shared/sources'
import { completeOAuthFlow, createOAuthFlowStarter, failAuthRequestIfSignInUnavailable, userRegistersRedirectUri } from './oauth'

const logger = { info: () => {} }
const stores: OAuthFlowStore[] = []

afterEach(() => {
  while (stores.length > 0) stores.pop()!.dispose()
})

function source(slug = 'gmail'): LoadedSource {
  return { config: { slug }, workspaceId: 'ws-1' } as unknown as LoadedSource
}

/** A starter whose provider preparation resolves when the test lets it. */
function harness(opts: { manualPrepare?: boolean } = {}) {
  const flowStore = new OAuthFlowStore()
  stores.push(flowStore)
  let prepareCount = 0
  const releases: Array<() => void> = []
  const prepare = (): Promise<PreparedOAuthFlow> => {
    const n = ++prepareCount
    const prepared: PreparedOAuthFlow = {
      authUrl: `https://accounts.example.com/auth?n=${n}`,
      state: `state-${n}`,
      codeVerifier: 'verifier',
      tokenEndpoint: 'https://oauth2.example.com/token',
      clientId: 'oauth-client',
      redirectUri: 'http://localhost:6477/callback',
      provider: 'google',
    }
    if (!opts.manualPrepare) return Promise.resolve(prepared)
    return new Promise(resolve => releases.push(() => resolve(prepared)))
  }
  const start = createOAuthFlowStarter({ flowStore, prepare, logger })
  return { flowStore, start, prepareCount: () => prepareCount, releaseNext: () => releases.shift()!() }
}

function request(overrides: Record<string, unknown> = {}) {
  return {
    workspaceId: 'ws-1',
    clientId: 'client-a',
    source: source(),
    sourceSlug: 'gmail',
    callbackUrl: 'http://localhost:6477/callback',
    joinLive: true,
    ...overrides,
  }
}

describe('oauth:start single flight', () => {
  it('a second start for the same source joins the live flow instead of opening another sign-in', async () => {
    const { flowStore, start, prepareCount } = harness()

    const owner = await start(request({ sessionId: 'session-1', authRequestId: 'auth-1' }))
    const joiner = await start(request({ clientId: 'client-b', sessionId: 'session-2', authRequestId: 'auth-2' }))

    expect('authUrl' in owner && owner.authUrl).toBe('https://accounts.example.com/auth?n=1')
    expect(joiner).toMatchObject({ joined: true, flowId: owner.flowId })
    expect(prepareCount()).toBe(1)
    expect(flowStore.getLiveForSource('ws-1', 'gmail')!.waiters).toEqual([
      { clientId: 'client-b', sessionId: 'session-2', authRequestId: 'auth-2' },
    ])
  })

  it('a start that arrives while the first is still preparing waits and joins it', async () => {
    const { start, prepareCount, releaseNext } = harness({ manualPrepare: true })

    const ownerPromise = start(request())
    const joinerPromise = start(request({ clientId: 'client-b' }))
    await Promise.resolve()
    releaseNext()

    const owner = await ownerPromise
    const joiner = await joinerPromise
    expect(joiner).toMatchObject({ joined: true, flowId: owner.flowId })
    expect(prepareCount()).toBe(1)
  })

  it('other sources and other workspaces get their own flow', async () => {
    const { start, prepareCount } = harness()

    const gmail = await start(request())
    const calendar = await start(request({ sourceSlug: 'calendar', source: source('calendar') }))
    const otherWorkspace = await start(request({ workspaceId: 'ws-2' }))

    expect('joined' in calendar).toBe(false)
    expect('joined' in otherWorkspace).toBe(false)
    expect(new Set([gmail.flowId, calendar.flowId, otherWorkspace.flowId]).size).toBe(3)
    expect(prepareCount()).toBe(3)
  })

  it('older clients that cannot join still get their own flow', async () => {
    const { start } = harness()

    const first = await start(request())
    const legacy = await start(request({ clientId: 'old-client', joinLive: undefined }))

    expect('authUrl' in legacy).toBe(true)
    expect(legacy.flowId).not.toBe(first.flowId)
  })

  it('once the flow ends, the next start owns a new one', async () => {
    const { flowStore, start } = harness()

    const first = await start(request())
    flowStore.remove('authUrl' in first ? first.state : '', { success: false, error: 'denied' })
    const next = await start(request({ clientId: 'client-b' }))

    expect('authUrl' in next).toBe(true)
    expect(next.flowId).not.toBe(first.flowId)
  })

  it('a restart replaces the live flow, releases its waiters and keeps their cards bound', async () => {
    const { flowStore, start } = harness()

    const first = await start(request({ sessionId: 'session-1', authRequestId: 'auth-1' }))
    await start(request({ clientId: 'client-b', sessionId: 'session-2', authRequestId: 'auth-2' }))
    const restarted = await start(request({ clientId: 'client-b', sessionId: 'session-2', authRequestId: 'auth-2', restart: true }))

    expect('authUrl' in restarted).toBe(true)
    expect(restarted.flowId).not.toBe(first.flowId)
    const replaced = flowStore.getStatus(first.flowId, 'ws-1')
    expect(replaced.live).toBe(false)
    expect(replaced.live === false && replaced.outcome?.error).toBe('The sign-in was restarted.')

    const live = flowStore.getLiveForSource('ws-1', 'gmail')!
    expect(live.flowId).toBe(restarted.flowId)
    expect(live.sessionId).toBe('session-2')
    expect(live.waiters).toEqual([{ clientId: 'client-a', sessionId: 'session-1', authRequestId: 'auth-1' }])
  })
})

describe('oauth:start callback URL check', () => {
  const WEB_CALLBACK = 'https://webui.example.com/api/oauth/callback'

  /** A starter that records the callback URL handed to the provider preparation. */
  function recording(webCallbackUrl?: string, sourceConfig: Record<string, unknown> = {}) {
    const flowStore = new OAuthFlowStore()
    stores.push(flowStore)
    const seen: Array<string | undefined> = []
    const start = createOAuthFlowStarter({
      flowStore,
      logger,
      webCallbackUrl,
      prepare: async (_source, options) => {
        seen.push(options.callbackUrl)
        return {
          authUrl: 'https://accounts.example.com/auth',
          state: `state-${seen.length}`,
          codeVerifier: 'verifier',
          tokenEndpoint: 'https://oauth2.example.com/token',
          clientId: 'oauth-client',
          redirectUri: options.callbackUrl ?? '',
          provider: (sourceConfig.provider as 'google' | 'mcp' | undefined) ?? 'google',
        }
      },
    })
    const req = (overrides: Record<string, unknown>) =>
      request({ source: { config: { slug: 'gmail', ...sourceConfig }, workspaceId: 'ws-1' }, joinLive: false, ...overrides })
    return { start, seen, req }
  }

  it('passes the desktop loopback callback through, with or without a Web UI origin', async () => {
    for (const web of [undefined, WEB_CALLBACK]) {
      const { start, seen, req } = recording(web)
      for (const callbackUrl of ['http://localhost:6477/callback', 'http://127.0.0.1:6478/callback', 'http://[::1]:6479/callback']) {
        await start(req({ callbackUrl, sourceSlug: callbackUrl }))
      }
      expect(seen).toEqual(['http://localhost:6477/callback', 'http://127.0.0.1:6478/callback', 'http://[::1]:6479/callback'])
    }
  })

  it('uses the configured Web UI callback, whatever the client sends', async () => {
    const { start, seen, req } = recording(WEB_CALLBACK)
    for (const callbackUrl of [
      WEB_CALLBACK,
      'https://evil.example/api/oauth/callback', // a spoofed Host / X-Forwarded-Host would end up here
      'http://127.0.0.1.evil.example:80/callback',
      'https://webui.example.com/api/oauth/callback?next=https://evil.example',
    ]) {
      const started = await start(req({ callbackUrl, sourceSlug: callbackUrl }))
      expect(started).toMatchObject({ redirectUri: WEB_CALLBACK, registerRedirectUri: true })
    }
    expect(seen).toEqual([WEB_CALLBACK, WEB_CALLBACK, WEB_CALLBACK, WEB_CALLBACK])
  })

  it('refuses a Web UI sign-in without a configured public origin, naming the URI to register', async () => {
    const { start, seen, req } = recording(undefined)
    await expect(start(req({ callbackUrl: 'https://webui.example.com/api/oauth/callback' }))).rejects.toThrow(
      'Set CRAFT_WEBUI_PUBLIC_URL (or MUSKEG_WEBUI_PUBLIC_URL) to https://webui.example.com on the server, restart it, ' +
      'and register https://webui.example.com/api/oauth/callback as a redirect URI',
    )
    // A non-https page origin is not offered as the example
    await expect(start(req({ callbackUrl: 'http://192.168.1.1:9100/api/oauth/callback' }))).rejects.toThrow(
      'register https://webui.example.com/api/oauth/callback',
    )
    for (const callbackUrl of ['http://evil.example/callback', 'javascript:alert(1)', 'not a url']) {
      await expect(start(req({ callbackUrl }))).rejects.toThrow('CRAFT_WEBUI_PUBLIC_URL')
    }
    expect(seen).toEqual([])
  })

  it('refuses a loopback callback from a Web UI (session-cookie) connection', async () => {
    const { start, seen, req } = recording(WEB_CALLBACK)
    await expect(start(req({ callbackUrl: 'http://127.0.0.1:6477/callback', fromBrowser: true })))
      .rejects.toThrow('a Web UI sign-in cannot use a loopback callback')
    // The Web UI's own value is replaced by the configured callback as usual
    await start(req({ callbackUrl: 'https://webui.example.com/api/oauth/callback', fromBrowser: true }))
    expect(seen).toEqual([WEB_CALLBACK])
  })

  it('tells the client whether the user registers the redirect URI', async () => {
    const mcp = recording(WEB_CALLBACK, { provider: 'mcp', type: 'mcp' })
    expect(await mcp.start(mcp.req({ callbackUrl: WEB_CALLBACK }))).toMatchObject({ redirectUri: WEB_CALLBACK, registerRedirectUri: false })
    // A client joining the live flow gets the same hint
    const google = recording(WEB_CALLBACK, { provider: 'google' })
    await google.start(google.req({ callbackUrl: WEB_CALLBACK }))
    expect(await google.start(google.req({ callbackUrl: WEB_CALLBACK, joinLive: true, clientId: 'client-b' })))
      .toMatchObject({ joined: true, redirectUri: WEB_CALLBACK, registerRedirectUri: true })
  })
})

describe('oauth:start with the real credential manager', () => {
  it('a Web UI Google sign-in redirects to the configured callback; the client value is ignored', async () => {
    const flowStore = new OAuthFlowStore()
    stores.push(flowStore)
    const credManager = new SourceCredentialManager()
    const start = createOAuthFlowStarter({
      flowStore,
      logger,
      webCallbackUrl: 'https://webui.example.com/api/oauth/callback',
      prepare: (src, options) => credManager.prepareOAuth(src, options),
    })
    const google = {
      config: {
        slug: 'gmail', provider: 'google',
        api: { baseUrl: 'https://gmail.googleapis.com/', authType: 'bearer', googleService: 'gmail', googleOAuthClientId: 'id', googleOAuthClientSecret: 'secret' },
      },
      workspaceId: 'ws-1',
    } as unknown as LoadedSource

    const started = await start(request({ source: google, callbackUrl: 'https://evil.example/api/oauth/callback', joinLive: false }))
    if (!('authUrl' in started)) throw new Error('expected a new flow')
    const authUrl = new URL(started.authUrl)
    expect(authUrl.searchParams.get('redirect_uri')).toBe('https://webui.example.com/api/oauth/callback')
    expect(authUrl.searchParams.get('state')).toBe(started.state)
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256')
    expect(started.authUrl).not.toContain('thecraftagents.com')
    expect(started.authUrl).not.toContain('evil.example')
    expect(started).toMatchObject({ redirectUri: 'https://webui.example.com/api/oauth/callback', registerRedirectUri: true })
  })
})

describe('userRegistersRedirectUri', () => {
  const flow = (provider: string, api: Record<string, unknown> = {}) =>
    ({ provider, source: { config: { api } } }) as unknown as Parameters<typeof userRegistersRedirectUri>[0]
  it('is true only for OAuth apps the user brings', () => {
    expect(userRegistersRedirectUri(flow('google'))).toBe(true)
    expect(userRegistersRedirectUri(flow('microsoft', { microsoftOAuthClientId: 'x' }))).toBe(true)
    expect(userRegistersRedirectUri(flow('microsoft'))).toBe(false)
    expect(userRegistersRedirectUri(flow('generic', { oauth: { clientId: 'x' } }))).toBe(true)
    expect(userRegistersRedirectUri(flow('generic'))).toBe(false)
    expect(userRegistersRedirectUri(flow('mcp'))).toBe(false)
    expect(userRegistersRedirectUri(flow('slack'))).toBe(false)
  })
})

describe('completeOAuthFlow', () => {
  function completionHarness(exchange: () => Promise<{ success: boolean; error?: string; email?: string }>) {
    const { flowStore, start } = harness()
    const calls: { fanOut: unknown[][]; completed: unknown[][]; pushed: string[] } = { fanOut: [], completed: [], pushed: [] }
    const complete = (state: string) => completeOAuthFlow({
      code: 'auth-code',
      state,
      flowStore,
      credManager: { exchangeAndStore: exchange },
      sessionManager: {
        completeAuthRequest: async (...args) => { calls.completed.push(args) },
        completeAuthRequestsForSource: (...args) => { calls.fanOut.push(args); return ['session-1', 'session-2'] },
      },
      pushSourcesChanged: (workspaceId) => calls.pushed.push(workspaceId),
      logger,
      clientId: 'client-a',
      workspaceId: 'ws-1',
    })
    return { flowStore, start, calls, complete }
  }

  it('a successful sign-in answers every session waiting on the source and tells joiners', async () => {
    const { flowStore, start, calls, complete } = completionHarness(async () => ({ success: true, email: 'me@example.com' }))
    const owner = await start(request({ sessionId: 'session-1', authRequestId: 'auth-1' }))
    await start(request({ clientId: 'client-b', sessionId: 'session-2', authRequestId: 'auth-2' }))
    await start(request({ clientId: 'client-c' })) // page banner: no card

    const result = await complete('authUrl' in owner ? owner.state : '')

    expect(result).toEqual({ success: true, email: 'me@example.com' })
    expect(calls.fanOut).toEqual([[
      'ws-1',
      'gmail',
      { email: 'me@example.com' },
      [{ sessionId: 'session-1', authRequestId: 'auth-1' }, { sessionId: 'session-2', authRequestId: 'auth-2' }],
    ]])
    expect(calls.completed).toEqual([])
    expect(calls.pushed).toEqual(['ws-1'])
    expect(flowStore.getStatus(owner.flowId, 'ws-1')).toEqual({
      live: false,
      outcome: { success: true, error: undefined, email: 'me@example.com' },
    })
  })

  it('a failed exchange fails only the card that started the flow; joined cards stay pending', async () => {
    const { flowStore, start, calls, complete } = completionHarness(async () => ({ success: false, error: 'invalid_grant' }))
    const owner = await start(request({ sessionId: 'session-1', authRequestId: 'auth-1' }))
    await start(request({ clientId: 'client-b', sessionId: 'session-2', authRequestId: 'auth-2' }))

    await complete('authUrl' in owner ? owner.state : '')

    expect(calls.fanOut).toEqual([])
    expect(calls.completed).toEqual([[
      'session-1',
      { requestId: 'auth-1', sourceSlug: 'gmail', success: false, error: 'invalid_grant' },
    ]])
    const status = flowStore.getStatus(owner.flowId, 'ws-1')
    expect(status.live === false && status.outcome?.error).toBe('invalid_grant')
  })

  it('an exchange that throws still ends the flow so joiners stop waiting', async () => {
    const { flowStore, start, calls, complete } = completionHarness(async () => { throw new Error('network down') })
    const owner = await start(request({ sessionId: 'session-1', authRequestId: 'auth-1' }))

    await expect(complete('authUrl' in owner ? owner.state : '')).rejects.toThrow('network down')

    expect(calls.fanOut).toEqual([])
    expect(flowStore.getLiveForSource('ws-1', 'gmail')).toBeNull()
    const status = flowStore.getStatus(owner.flowId, 'ws-1')
    expect(status.live === false && status.outcome?.error).toBe('network down')
  })

  it('a second completion with the same state is refused while the first exchange runs (no second exchange)', async () => {
    let exchanges = 0
    let finish!: (r: { success: boolean }) => void
    const { start, complete } = completionHarness(() => {
      exchanges++
      return new Promise((resolve) => { finish = resolve })
    })
    const owner = await start(request({}))
    const state = 'authUrl' in owner ? owner.state : ''

    const first = complete(state)
    await expect(complete(state)).rejects.toThrow('already being completed')
    expect(exchanges).toBe(1)

    finish({ success: true })
    expect((await first).success).toBe(true)
    // After completion the state is gone entirely
    await expect(complete(state)).rejects.toThrow('Unknown or expired OAuth flow')
    expect(exchanges).toBe(1)
  })

  it('only the owning client can complete over RPC', async () => {
    const { start, complete } = completionHarness(async () => ({ success: true }))
    const owner = await start(request({ clientId: 'someone-else' }))

    await expect(complete('authUrl' in owner ? owner.state : '')).rejects.toThrow('owned by different client')
  })
})

describe('oauth:start when Slack sign-in is unavailable (#70)', () => {
  function recorder() {
    const completed: unknown[][] = []
    return { completed, sessionManager: { completeAuthRequest: async (...args: unknown[]) => { completed.push(args) } } }
  }

  it("fails the card that asked, with the user-facing message", async () => {
    const { completed, sessionManager } = recorder()
    await failAuthRequestIfSignInUnavailable(new SlackSignInUnavailableError(), { sourceSlug: 'slack', sessionId: 'session-1', authRequestId: 'auth-1' }, sessionManager as never)
    expect(completed).toEqual([[
      'session-1',
      { requestId: 'auth-1', sourceSlug: 'slack', success: false, error: SLACK_SIGN_IN_UNAVAILABLE_MESSAGE },
    ]])
  })

  it('leaves cards alone for other (possibly transient) start errors or without a card', async () => {
    const { completed, sessionManager } = recorder()
    await failAuthRequestIfSignInUnavailable(new Error('discovery timed out'), { sourceSlug: 'linear', sessionId: 'session-1', authRequestId: 'auth-1' }, sessionManager as never)
    await failAuthRequestIfSignInUnavailable(new SlackSignInUnavailableError(), { sourceSlug: 'slack' }, sessionManager as never)
    expect(completed).toEqual([])
  })
})
