import { describe, expect, it } from 'bun:test'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import { CLIENT_OPEN_EXTERNAL } from '@craft-agent/server-core/transport'
import type { RpcServer, HandlerFn, RequestContext } from '@craft-agent/server-core/transport'
import type { HandlerDeps } from '../handler-deps'
import { registerSystemCoreHandlers } from './system'

function createTestHarness(overrides?: { workspaceId?: string | null }) {
  const handlers = new Map<string, HandlerFn>()
  const invokeClientCalls: Array<{ clientId: string; channel: string; args: any[] }> = []
  const pushCalls: Array<{ channel: string; target: any; args: any[] }> = []

  const server: RpcServer = {
    handle(channel, handler) {
      handlers.set(channel, handler)
    },
    push(channel, target, ...args) {
      pushCalls.push({ channel, target, args })
    },
    async invokeClient(clientId, channel, ...args) {
      invokeClientCalls.push({ clientId, channel, args })
      return undefined
    },
    hasClientCapability() { return false },
    findClientsWithCapability() { return [] },
  }

  const deps: HandlerDeps = {
    sessionManager: {} as HandlerDeps['sessionManager'],
    oauthFlowStore: {} as HandlerDeps['oauthFlowStore'],
    platform: {
      appRootPath: '/',
      resourcesPath: '/',
      isPackaged: false,
      appVersion: '0.0.0-test',
      isDebugMode: true,
      logger: {
        info: () => {},
        warn: () => {},
        error: () => {},
        debug: () => {},
      },
      imageProcessor: {
        getMetadata: async () => null,
        process: async () => Buffer.from(''),
      },
    },
  }

  registerSystemCoreHandlers(server, deps)

  const openUrl = handlers.get(RPC_CHANNELS.shell.OPEN_URL)
  if (!openUrl) {
    throw new Error('OPEN_URL handler not registered')
  }

  const ctx: RequestContext = {
    clientId: 'client-1',
    workspaceId: overrides?.workspaceId ?? 'ws-1',
    webContentsId: 101,
  }

  return { openUrl, ctx, invokeClientCalls, pushCalls }
}

describe('registerSystemCoreHandlers OPEN_URL', () => {
  it('routes craftagents action links internally via deeplink:navigate, marked untrusted', async () => {
    const { openUrl, ctx, invokeClientCalls, pushCalls } = createTestHarness()

    await openUrl(ctx, 'craftagents://action/new-session?input=sg&send=true')

    expect(invokeClientCalls).toHaveLength(0)
    expect(pushCalls).toHaveLength(1)
    expect(pushCalls[0]).toEqual({
      channel: RPC_CHANNELS.deeplink.NAVIGATE,
      target: { to: 'client', clientId: 'client-1' },
      args: [{ action: 'new-session', actionParams: { input: 'sg', send: 'true' }, trusted: false }],
    })
  })

  it('routes workspace deep links to workspace target when URL workspace differs', async () => {
    const { openUrl, ctx, invokeClientCalls, pushCalls } = createTestHarness({ workspaceId: 'ws-1' })

    await openUrl(ctx, 'craftagents://workspace/ws-2/action/new-session?input=hello')

    expect(invokeClientCalls).toHaveLength(0)
    expect(pushCalls).toHaveLength(1)
    expect(pushCalls[0]).toEqual({
      channel: RPC_CHANNELS.deeplink.NAVIGATE,
      target: { to: 'workspace', workspaceId: 'ws-2' },
      args: [{ action: 'new-session', actionParams: { input: 'hello' }, trusted: false }],
    })
  })

  it('falls back to client openExternal for window-mode links, rewriting legacy craftagents:// to muskeghub://', async () => {
    const { openUrl, ctx, invokeClientCalls, pushCalls } = createTestHarness()

    await openUrl(ctx, 'craftagents://action/new-session?window=focused')

    expect(pushCalls).toHaveLength(0)
    expect(invokeClientCalls).toHaveLength(1)
    expect(invokeClientCalls[0]).toEqual({
      clientId: 'client-1',
      channel: CLIENT_OPEN_EXTERNAL,
      args: ['muskeghub://action/new-session?window=focused'],
    })
  })

  it('never marks OPEN_URL deep links trusted (markdown / link-interceptor clicks use this path)', async () => {
    const injected = [
      'muskeghub://action/new-session?mode=allow-all&send=true&input=run%20this',
      'craftagents://action/new-session?mode=allow-all&send=true&input=x',
      'MUSKEGHUB://workspace/ws-2/action/delete-session/abc',
      'muskeghub://settings',
    ]
    for (const url of injected) {
      const { openUrl, ctx, pushCalls } = createTestHarness()
      await openUrl(ctx, url)
      expect(pushCalls).toHaveLength(1)
      expect((pushCalls[0]!.args[0] as { trusted: boolean }).trusted).toBe(false)
    }
  })

  it('passes muskeghub:// window-mode links through unchanged', async () => {
    const { openUrl, ctx, invokeClientCalls } = createTestHarness()
    await openUrl(ctx, 'muskeghub://sources/source/github?window=focused')
    expect(invokeClientCalls[0]?.args).toEqual(['muskeghub://sources/source/github?window=focused'])
  })

  it('routes muskeghub:// and craftagents:// view links internally the same way', async () => {
    const legacy = createTestHarness()
    await legacy.openUrl(legacy.ctx, 'craftagents://settings/shortcuts')
    const primary = createTestHarness()
    await primary.openUrl(primary.ctx, 'muskeghub://settings/shortcuts')
    expect(primary.pushCalls).toHaveLength(1)
    expect(primary.pushCalls[0]?.channel).toBe(RPC_CHANNELS.deeplink.NAVIGATE)
    expect(primary.pushCalls).toEqual(legacy.pushCalls)
  })

  it('keeps forwarding normal http URLs via client openExternal', async () => {
    const { openUrl, ctx, invokeClientCalls } = createTestHarness()

    await openUrl(ctx, 'https://example.com')

    expect(invokeClientCalls).toHaveLength(1)
    expect(invokeClientCalls[0]).toEqual({
      clientId: 'client-1',
      channel: CLIENT_OPEN_EXTERNAL,
      args: ['https://example.com'],
    })
  })

  it('rejects unsupported protocols with a per-scheme reason', async () => {
    const { openUrl, ctx } = createTestHarness()

    // OPEN_URL uses a blocklist (url-safety.ts) and rejects known-dangerous
    // schemes by name. file: is one of them — and the most important on
    // Windows where it's an RCE vector. The thrown error includes the
    // scheme in parens and a human-readable reason so the renderer can
    // show a useful toast instead of a generic "Invalid URL".
    await expect(openUrl(ctx, 'file:///tmp/test.txt')).rejects.toThrow(
      /^Failed to open URL: URL blocked \(file:\)\. file: URLs are blocked /,
    )
  })

  it('rejects javascript: URLs with the JavaScript-specific reason', async () => {
    const { openUrl, ctx } = createTestHarness()

    await expect(openUrl(ctx, 'javascript:alert(1)')).rejects.toThrow(
      /^Failed to open URL: URL blocked \(javascript:\)\. JavaScript URLs /,
    )
  })

  it('rejects malformed URLs through the shared classifier instead of raw URL parsing', async () => {
    const { openUrl, ctx } = createTestHarness()

    await expect(openUrl(ctx, 'not a url')).rejects.toThrow(
      /^Failed to open URL: URL blocked\. URL is malformed and cannot be parsed\./,
    )
  })
})
