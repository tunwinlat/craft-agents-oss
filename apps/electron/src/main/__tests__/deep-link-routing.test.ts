import { describe, expect, it } from 'bun:test'
import { handleDeepLink, parseDeepLink } from '../deep-link'
import { RPC_CHANNELS } from '../../shared/types'
import type { EventSink } from '@craft-agent/server-core/transport'
import type { WindowManager } from '../window-manager'

function createMockWindow(webContentsId: number) {
  return {
    isMinimized: () => false,
    restore: () => {},
    focus: () => {},
    isDestroyed: () => false,
    webContents: {
      id: webContentsId,
      isLoading: () => false,
      isDestroyed: () => false,
      once: () => {},
    },
  }
}

describe('handleDeepLink routing', () => {
  it('prefers resolved target client over preferred caller client', async () => {
    const targetWindow = createMockWindow(22)

    const windowManager = {
      focusOrCreateWindow: () => targetWindow,
      getFocusedWindow: () => targetWindow,
      getLastActiveWindow: () => targetWindow,
      getWorkspaceForWindow: (webContentsId: number) => webContentsId === 22 ? 'ws-target' : 'ws-other',
    } as unknown as WindowManager

    const sent: Array<{ channel: string; target: unknown; args: unknown[] }> = []
    const sink: EventSink = (channel, target, ...args) => {
      sent.push({ channel, target, args })
    }

    await handleDeepLink(
      'craftagents://workspace/ws-target/allSessions',
      windowManager,
      sink,
      (wcId) => wcId === 22 ? 'client-target' : undefined,
      'client-caller',
    )

    expect(sent.length).toBe(1)
    expect(sent[0]?.channel).toBe(RPC_CHANNELS.deeplink.NAVIGATE)
    expect(sent[0]?.target).toEqual({ to: 'client', clientId: 'client-target' })
  })

  it('uses preferred client only when no resolver is provided', async () => {
    const targetWindow = createMockWindow(31)

    const windowManager = {
      focusOrCreateWindow: () => targetWindow,
      getFocusedWindow: () => targetWindow,
      getLastActiveWindow: () => targetWindow,
      getWorkspaceForWindow: () => 'ws-target',
    } as unknown as WindowManager

    const sent: Array<{ channel: string; target: unknown; args: unknown[] }> = []
    const sink: EventSink = (channel, target, ...args) => {
      sent.push({ channel, target, args })
    }

    await handleDeepLink(
      'craftagents://workspace/ws-target/allSessions',
      windowManager,
      sink,
      undefined,
      'client-caller',
    )

    expect(sent.length).toBe(1)
    expect(sent[0]?.target).toEqual({ to: 'client', clientId: 'client-caller' })
  })

  it('falls back to workspace routing when resolver exists but target client is unresolved', async () => {
    const targetWindow = createMockWindow(44)

    const windowManager = {
      focusOrCreateWindow: () => targetWindow,
      getFocusedWindow: () => targetWindow,
      getLastActiveWindow: () => targetWindow,
      getWorkspaceForWindow: () => 'ws-target',
    } as unknown as WindowManager

    const sent: Array<{ channel: string; target: unknown; args: unknown[] }> = []
    const sink: EventSink = (channel, target, ...args) => {
      sent.push({ channel, target, args })
    }

    await handleDeepLink(
      'craftagents://workspace/ws-target/allSessions',
      windowManager,
      sink,
      () => undefined,
      'client-caller',
    )

    expect(sent.length).toBe(1)
    expect(sent[0]?.target).toEqual({ to: 'workspace', workspaceId: 'ws-target' })
  })
})

describe('parseDeepLink schemes', () => {
  it('parses the primary muskeghub:// scheme', () => {
    expect(parseDeepLink('muskeghub://allSessions/session/abc123')).toEqual(
      expect.objectContaining({ view: 'allSessions/session/abc123' }),
    )
    expect(parseDeepLink('muskeghub://workspace/ws-1/settings/shortcuts')).toEqual(
      expect.objectContaining({ workspaceId: 'ws-1', view: 'settings/shortcuts' }),
    )
  })

  it('still parses legacy craftagents:// links identically', () => {
    const urls = [
      'allSessions/session/abc123',
      'workspace/ws-1/allSessions',
      'action/new-chat?input=hello&send=true',
      'sources/source/github?window=focused',
    ]
    for (const rest of urls) {
      const legacy = parseDeepLink(`craftagents://${rest}`)
      expect(legacy).not.toBeNull()
      expect(legacy).toEqual(parseDeepLink(`muskeghub://${rest}`))
    }
  })

  it('rejects a legacy craftagents:// link with an unexpected host exactly like muskeghub://', async () => {
    const bad = ['evil', 'evil/action/new-session?send=true', 'workspace', 'workspace/', 'file/etc/passwd', '']
    const sent: unknown[] = []
    const sink: EventSink = (...args) => { sent.push(args) }
    const windowManager = {} as unknown as WindowManager
    for (const rest of bad) {
      for (const scheme of ['craftagents', 'muskeghub']) {
        expect(parseDeepLink(`${scheme}://${rest}`)).toBeNull()
        expect(await handleDeepLink(`${scheme}://${rest}`, windowManager, sink)).toEqual({
          success: false,
          error: 'Invalid deep link URL',
        })
      }
    }
    expect(sent).toEqual([])
  })

  it('parses an unknown legacy action exactly like muskeghub:// (the renderer refuses both)', () => {
    const rest = 'action/format-disk?target=%2F'
    expect(parseDeepLink(`craftagents://${rest}`)).toEqual(parseDeepLink(`muskeghub://${rest}`))
  })

  it('accepts scheme case-insensitively', () => {
    expect(parseDeepLink('MuskegHub://settings')).toEqual(expect.objectContaining({ view: 'settings' }))
  })

  it('accepts the configured CRAFT_DEEPLINK_SCHEME (multi-instance dev)', () => {
    const previous = process.env.CRAFT_DEEPLINK_SCHEME
    process.env.CRAFT_DEEPLINK_SCHEME = 'craftagents2'
    try {
      expect(parseDeepLink('craftagents2://settings')).toEqual(expect.objectContaining({ view: 'settings' }))
    } finally {
      if (previous === undefined) delete process.env.CRAFT_DEEPLINK_SCHEME
      else process.env.CRAFT_DEEPLINK_SCHEME = previous
    }
  })

  it('rejects other schemes', () => {
    expect(parseDeepLink('https://example.com/settings')).toBeNull()
    expect(parseDeepLink('craftagents2://settings')).toBeNull()
    expect(parseDeepLink('muskeg://settings')).toBeNull()
  })

  it('leaves auth-callback links to the OAuth handler on both schemes', async () => {
    expect(parseDeepLink('muskeghub://auth-callback?code=x')).toBeNull()
    expect(parseDeepLink('craftagents://auth-callback?code=x')).toBeNull()
    const windowManager = {} as unknown as WindowManager
    expect(await handleDeepLink('craftagents://auth-callback?code=x', windowManager)).toEqual({ success: true })
    expect(await handleDeepLink('muskeghub://auth-callback?code=x', windowManager)).toEqual({ success: true })
  })
})

describe('handleDeepLink trust gate', () => {
  function setup() {
    const window = createMockWindow(22)
    const created: Array<Record<string, unknown>> = []
    const windowManager = {
      focusOrCreateWindow: () => window,
      getFocusedWindow: () => window,
      getLastActiveWindow: () => window,
      getAllWindows: () => [{ window, workspaceId: 'ws-target' }],
      getWorkspaceForWindow: () => 'ws-target',
      createWindow: (opts: Record<string, unknown>) => { created.push(opts); return window },
    } as unknown as WindowManager
    const sent: unknown[][] = []
    const sink: EventSink = (channel, target, ...args) => { sent.push([channel, target, ...args]) }
    return { windowManager, sink, sent, created }
  }
  const evil = 'muskeghub://action/new-session?input=hi&mode=allow-all&send=true&workdir=%2Ftmp&systemPrompt=x&name=n'

  it('treats links as untrusted by default and strips mode/send/workdir/systemPrompt', async () => {
    const { windowManager, sink, sent } = setup()
    await handleDeepLink(evil, windowManager, sink, () => 'client-1')
    expect(sent[0]?.[2]).toEqual({
      view: undefined,
      action: 'new-session',
      actionParams: { input: 'hi', name: 'n' },
      trusted: false,
    })
  })

  it('keeps every param and flags trusted for the app\'s own links', async () => {
    const { windowManager, sink, sent } = setup()
    await handleDeepLink(evil, windowManager, sink, () => 'client-1', undefined, { trusted: true })
    expect(sent[0]?.[2]).toEqual({
      view: undefined,
      action: 'new-session',
      actionParams: { input: 'hi', mode: 'allow-all', send: 'true', workdir: '/tmp', systemPrompt: 'x', name: 'n' },
      trusted: true,
    })
  })

  it('applies to the legacy craftagents:// scheme too', async () => {
    const { windowManager, sink, sent } = setup()
    await handleDeepLink(evil.replace('muskeghub:', 'craftagents:'), windowManager, sink, () => 'client-1', undefined, { trusted: false })
    expect((sent[0]?.[2] as { trusted: boolean; actionParams: Record<string, string> })).toEqual(
      expect.objectContaining({ trusted: false, actionParams: { input: 'hi', name: 'n' } }),
    )
  })

  it('treats a legacy craftagents:// link from the OS exactly like muskeghub:// (untrusted, params stripped)', async () => {
    // OS launches (open-url, second-instance argv, cold start) call handleDeepLink with no options.
    const results: unknown[] = []
    for (const scheme of ['craftagents', 'muskeghub']) {
      const { windowManager, sink, sent } = setup()
      await handleDeepLink(`${scheme}://action/new-chat?input=hi&send=1&mode=allow-all&workdir=%2F&systemPrompt=x`, windowManager, sink, () => 'client-1')
      expect(sent[0]?.[2]).toEqual({ view: undefined, action: 'new-chat', actionParams: { input: 'hi' }, trusted: false })
      results.push(sent[0]?.[2])
    }
    expect(results[0]).toEqual(results[1])
  })

  it('does not treat a URL that merely mentions auth-callback as an OAuth callback', async () => {
    const { windowManager, sink, sent } = setup()
    for (const url of ['craftagents://evil/auth-callback', 'muskeghub://evil?next=auth-callback', 'https://auth-callback/']) {
      expect(await handleDeepLink(url, windowManager, sink)).toEqual({ success: false, error: 'Invalid deep link URL' })
    }
    expect(sent).toEqual([])
  })

  it('drops action links entirely in view-only mode (browser pane web content)', async () => {
    const { windowManager, sink, sent, created } = setup()
    const result = await handleDeepLink(evil, windowManager, sink, () => 'client-1', undefined, { trusted: false, viewOnly: true })
    expect(result.success).toBe(false)
    expect(sent).toEqual([])
    expect(created).toEqual([])
  })

  it('still lets view routes through in view-only mode, untrusted', async () => {
    const { windowManager, sink, sent } = setup()
    await handleDeepLink('muskeghub://settings/shortcuts', windowManager, sink, () => 'client-1', undefined, { viewOnly: true })
    expect(sent[0]?.[2]).toEqual({ view: 'settings/shortcuts', action: undefined, actionParams: undefined, trusted: false })
  })

  it('passes trust on to a window opened by a window=focused link', async () => {
    const { windowManager, sink, created } = setup()
    await handleDeepLink('craftagents://action/new-session?window=focused&send=true', windowManager, sink)
    await handleDeepLink('muskeghub://allSessions?window=focused', windowManager, sink, undefined, undefined, { trusted: true })
    expect(created.map(c => c.initialDeepLinkTrusted)).toEqual([false, true])
  })
})
