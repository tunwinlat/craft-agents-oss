/**
 * MessagingGateway — inline button press access gating. Regression for
 * PR #348 review item "Block #1: Inline buttons completely bypass access
 * control".
 *
 * Telegram inline buttons are visible to every member of a supergroup
 * topic, so without this gate any non-owner can tap `bind:`, `perm:`, or
 * `plan:` callback buttons and bypass the text-side filter. The gate
 * checks workspace-owner status for `bind:` and binding-level access
 * for `perm:`/`plan:`.
 */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { ISessionManager } from '@craft-agent/server-core/handlers'
import { MessagingGateway } from '../gateway'
import type { SessionEvent } from '../renderer'
import type {
  ButtonPress,
  IncomingMessage,
  MessagingConfig,
  PlatformAdapter,
  SentMessage,
} from '../types'

let storageDir: string

beforeEach(() => {
  storageDir = mkdtempSync(join(tmpdir(), 'gateway-btn-'))
})

afterEach(() => {
  rmSync(storageDir, { recursive: true, force: true })
})

interface FakeAdapter extends PlatformAdapter {
  fireButton: (press: ButtonPress) => Promise<void>
  fireMessage: (msg: IncomingMessage) => Promise<void>
  sent: string[]
}

function makeFakeAdapter(): FakeAdapter {
  let buttonHandler: ((press: ButtonPress) => Promise<void>) | null = null
  let messageHandler: ((msg: IncomingMessage) => Promise<void>) | null = null
  const sent: string[] = []
  const adapter = {
    platform: 'telegram' as const,
    capabilities: {
      messageEditing: true,
      inlineButtons: true,
      maxButtons: 10,
      maxMessageLength: 4096,
      markdown: 'v2' as const,
      webhookSupport: false,
    },
    initialize: async () => {},
    destroy: async () => {},
    isConnected: () => true,
    onMessage(h: (msg: IncomingMessage) => Promise<void>) {
      messageHandler = h
    },
    onButtonPress(h: (press: ButtonPress) => Promise<void>) {
      buttonHandler = h
    },
    sendText: mock(async (_channelId: string, text: string) => {
      sent.push(text)
      return { platform: 'telegram', channelId: _channelId, messageId: String(sent.length) }
    }),
    editMessage: async () => {},
    sendButtons: async () => ({ platform: 'telegram' as const, channelId: '', messageId: '0' }),
    sendTyping: async () => {},
    sendFile: async () => ({ platform: 'telegram' as const, channelId: '', messageId: '0' }),
  } as unknown as FakeAdapter
  ;(adapter as { sent: string[] }).sent = sent
  ;(adapter as { fireButton: (press: ButtonPress) => Promise<void> }).fireButton = (press) =>
    buttonHandler!(press)
  ;(adapter as { fireMessage: (msg: IncomingMessage) => Promise<void> }).fireMessage = (msg) =>
    messageHandler!(msg)
  return adapter
}

function makeStubSessionManager(): ISessionManager {
  return {
    getSessionSnapshot: (id: string) => ({ id, name: id, workspaceId: 'ws-test' } as never),
    sendMessage: async () => {},
    admitMessage: mock(async () => ({ messageId: 'm1', outcome: 'started' })),
    cancelProcessing: async () => {},
    respondToPermission: mock(() => true),
    acceptPlan: mock(async () => {}),
    setPendingPlanExecution: mock(async () => {}),
    clearPendingPlanExecution: mock(async () => {}),
    setAutomationBinder: () => {},
  } as unknown as ISessionManager
}

interface Harness {
  gateway: MessagingGateway
  adapter: FakeAdapter
  sessionManager: ISessionManager
  workspaceConfig: MessagingConfig
}

async function makeHarness(args: { workspaceConfig: MessagingConfig }): Promise<Harness> {
  const sessionManager = makeStubSessionManager()
  const gateway = new MessagingGateway({
    sessionManager,
    workspaceId: 'ws-test',
    storageDir,
    getWorkspaceConfig: () => args.workspaceConfig,
  })
  const adapter = makeFakeAdapter()
  gateway.registerAdapter(adapter)
  await gateway.start()
  return { gateway, adapter, sessionManager, workspaceConfig: args.workspaceConfig }
}

function buildPress(overrides: Partial<ButtonPress> = {}): ButtonPress {
  return {
    platform: 'telegram',
    channelId: 'chat-1',
    messageId: '1',
    senderId: 'sender-A',
    buttonId: 'bind:sess-A',
    ...overrides,
  }
}

/**
 * Drive a `permission_request` event through the gateway so the renderer
 * sends the inline keyboard and the gateway records a `permissionMessages`
 * entry for `requestId`. Required setup for any `perm:` button-press test
 * post-#726 — without it the press is correctly dropped as stale.
 */
async function registerPermissionPrompt(
  gateway: MessagingGateway,
  args: { sessionId: string; requestId: string; channelId?: string },
): Promise<void> {
  const event: SessionEvent = {
    type: 'permission_request',
    sessionId: args.sessionId,
    request: {
      requestId: args.requestId,
      toolName: 'bash',
      description: 'run tests',
    },
  }
  gateway.onSessionEvent('session:event', { to: 'workspace', workspaceId: 'ws-test' }, event)
  // renderer.handle is dispatched as fire-and-forget; let the
  // sendButtons → recordPermissionMessage chain settle before the test
  // simulates the user tapping the button.
  await Promise.resolve()
  await Promise.resolve()
}

describe('MessagingGateway button-press access gate', () => {
  it('unbinds a session moved into Private, blocks chat output and refuses stale bind buttons', async () => {
    const { adapter, gateway, sessionManager } = await makeHarness({
      workspaceConfig: { enabled: true, platforms: { telegram: { enabled: true, accessMode: 'open' } } },
    })
    const press = buildPress()
    await adapter.fireButton(press)
    expect(gateway.getBindingStore().getAll().map(binding => binding.sessionId)).toEqual(['sess-A'])

    sessionManager.getSessionSnapshot = (id: string) => ({
      id, name: 'Synthetic private title', workspaceId: 'ws-test', isPrivate: true,
    } as never)
    const target = { to: 'workspace', workspaceId: 'ws-test' } as const
    gateway.onSessionEvent('session:event', target, {
      type: 'session_metadata_changed', sessionId: 'sess-A', changes: { isPrivate: true },
    })
    expect(gateway.getBindingStore().getAll()).toEqual([])

    gateway.onSessionEvent('session:event', target, {
      type: 'error', sessionId: 'sess-A', error: 'Synthetic private output',
    })
    await adapter.fireButton(press)
    expect(adapter.sent.at(-1)).toBe('Session not found.')
    expect(adapter.sent.join(' ')).not.toMatch(/Synthetic private/)
    expect(gateway.getBindingStore().getAll()).toEqual([])
  })


  it('stops a split response when its binding is removed during the first send', async () => {
    const { adapter, gateway } = await makeHarness({
      workspaceConfig: { enabled: true, platforms: { telegram: { enabled: true, accessMode: 'open' } } },
    })
    const store = gateway.getBindingStore()
    const binding = store.bind('ws-test', 'sess-A', 'telegram', 'chat-1', undefined, { responseMode: 'final_only' })
    adapter.capabilities.maxMessageLength = 12
    const sending = Promise.withResolvers<void>()
    const release = Promise.withResolvers<SentMessage>()
    const sendText = mock(async () => {
      sending.resolve()
      return release.promise
    })
    adapter.sendText = sendText
    const target = { to: 'workspace', workspaceId: 'ws-test' } as const
    gateway.onSessionEvent('session:event', target, {
      type: 'text_complete', sessionId: 'sess-A', text: 'First line\nSecond line\nThird line',
    })
    gateway.onSessionEvent('session:event', target, { type: 'complete', sessionId: 'sess-A' })
    await sending.promise
    store.unbindById(binding.id)
    release.resolve({ platform: 'telegram', channelId: 'chat-1', messageId: 'first' })
    await new Promise(resolve => setImmediate(resolve))
    expect(sendText).toHaveBeenCalledTimes(1)
  })

  it('stops an attached plan and its fallback after Private revokes the binding', async () => {
    const { adapter, gateway, sessionManager } = await makeHarness({
      workspaceConfig: { enabled: true, platforms: { telegram: { enabled: true, accessMode: 'open' } } },
    })
    const store = gateway.getBindingStore()
    store.bind('ws-test', 'sess-A', 'telegram', 'chat-1', undefined, { approvalChannel: 'chat' })
    const sending = Promise.withResolvers<void>()
    const release = Promise.withResolvers<SentMessage>()
    adapter.sendButtons = mock(async () => {
      sending.resolve()
      return release.promise
    })
    const sendFile = mock(async () => ({ platform: 'telegram' as const, channelId: 'chat-1', messageId: 'file' }))
    adapter.sendFile = sendFile
    const target = { to: 'workspace', workspaceId: 'ws-test' } as const
    gateway.onSessionEvent('session:event', target, {
      type: 'plan_submitted', sessionId: 'sess-A',
      message: { planPath: '/example/plan.md', content: 'Synthetic plan\n'.repeat(400) },
    })
    await sending.promise
    sessionManager.getSessionSnapshot = id => ({ id, workspaceId: 'ws-test', isPrivate: true } as never)
    gateway.onSessionEvent('session:event', target, {
      type: 'session_metadata_changed', sessionId: 'sess-A', changes: { isPrivate: true },
    })
    release.resolve({ platform: 'telegram', channelId: 'chat-1', messageId: 'plan-buttons' })
    await new Promise(resolve => setImmediate(resolve))
    expect(store.getAll()).toEqual([])
    expect(sendFile).not.toHaveBeenCalled()
    expect(adapter.sent).toEqual([])
  })

  it('rejects bind: button press from non-owner on locked-down workspace', async () => {
    const h = await makeHarness({
      workspaceConfig: {
        enabled: true,
        platforms: {
          telegram: {
            enabled: true,
            accessMode: 'owner-only',
            owners: [{ userId: 'owner-1', addedAt: 0 }],
          },
        },
      },
    })
    await h.adapter.fireButton(buildPress({ buttonId: 'bind:sess-A', senderId: 'stranger' }))
    // No "Bound to" reply emitted; only the friendly rejection (or nothing
    // if the cooldown bites). Either way: NO bind side-effect.
    expect(h.adapter.sent.some((s) => s.includes('Bound to'))).toBe(false)
    // The friendly rejection should land at least once.
    expect(h.adapter.sent.some((s) => s.includes('private'))).toBe(true)
  })

  it('allows bind: button press from workspace owner', async () => {
    const h = await makeHarness({
      workspaceConfig: {
        enabled: true,
        platforms: {
          telegram: {
            enabled: true,
            accessMode: 'owner-only',
            owners: [{ userId: 'owner-1', addedAt: 0 }],
          },
        },
      },
    })
    await h.adapter.fireButton(buildPress({ buttonId: 'bind:sess-A', senderId: 'owner-1' }))
    expect(h.adapter.sent.some((s) => s.includes('Bound to'))).toBe(true)
  })

  it('rejects perm: button press from non-binding-allow-list sender', async () => {
    const h = await makeHarness({
      workspaceConfig: {
        enabled: true,
        platforms: { telegram: { enabled: true, accessMode: 'open' } },
      },
    })
    // Bind a session in allow-list mode that excludes Bob.
    h.gateway.getBindingStore().bind(
      'ws-test',
      'sess-A',
      'telegram',
      'chat-1',
      undefined,
      { accessMode: 'allow-list', allowedSenderIds: ['alice'] },
    )
    await registerPermissionPrompt(h.gateway, {
      sessionId: 'sess-A',
      requestId: 'request-1',
      channelId: 'chat-1',
    })

    await h.adapter.fireButton(
      buildPress({
        buttonId: 'perm:allow:request-1',
        channelId: 'chat-1',
        senderId: 'bob',
      }),
    )

    // respondToPermission must NOT have been called.
    expect(h.sessionManager.respondToPermission).not.toHaveBeenCalled()
    expect(h.adapter.sent.some((s) => s.includes('allow-list'))).toBe(true)
  })

  it('allows perm: button press from binding-allow-list sender', async () => {
    const h = await makeHarness({
      workspaceConfig: {
        enabled: true,
        platforms: { telegram: { enabled: true, accessMode: 'open' } },
      },
    })
    h.gateway.getBindingStore().bind(
      'ws-test',
      'sess-A',
      'telegram',
      'chat-1',
      undefined,
      { accessMode: 'allow-list', allowedSenderIds: ['alice'] },
    )
    await registerPermissionPrompt(h.gateway, {
      sessionId: 'sess-A',
      requestId: 'request-1',
      channelId: 'chat-1',
    })
    await h.adapter.fireButton(
      buildPress({
        buttonId: 'perm:allow:request-1',
        channelId: 'chat-1',
        senderId: 'alice',
      }),
    )
    expect(h.sessionManager.respondToPermission).toHaveBeenCalled()
  })

  it('silent-drops bot senders on button press (no reply, no side-effect)', async () => {
    const h = await makeHarness({
      workspaceConfig: {
        enabled: true,
        platforms: {
          telegram: {
            enabled: true,
            accessMode: 'owner-only',
            owners: [{ userId: 'owner-1', addedAt: 0 }],
          },
        },
      },
    })
    await h.adapter.fireButton(
      buildPress({ buttonId: 'bind:sess-A', senderId: 'bot-id', senderIsBot: true }),
    )
    expect(h.adapter.sent.length).toBe(0)
  })

  it('non-owner perm: rejection lands the sender in the pending store', async () => {
    const h = await makeHarness({
      workspaceConfig: {
        enabled: true,
        platforms: { telegram: { enabled: true, accessMode: 'open' } },
      },
    })
    const binding = h.gateway.getBindingStore().bind(
      'ws-test',
      'sess-A',
      'telegram',
      'chat-1',
      undefined,
      { accessMode: 'allow-list', allowedSenderIds: ['alice'] },
    )
    await h.adapter.fireButton(
      buildPress({
        buttonId: 'perm:allow:request-1',
        channelId: 'chat-1',
        senderId: 'bob',
      }),
    )
    const pending = h.gateway.getPendingStore().list('telegram')
    expect(pending).toHaveLength(1)
    expect(pending[0]!.userId).toBe('bob')
    expect(pending[0]!.reason).toBe('not-on-binding-allowlist')
    expect(pending[0]!.bindingId).toBe(binding.id)
  })
})
