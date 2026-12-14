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
