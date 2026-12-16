/**
 * Tests for browser handler broadcast + LIST.
 *
 * Workspace isolation contract: enforced renderer-side via
 * filterInstancesForWorkspace (which handles both the local and remote-mirror
 * workspace ids). The server-side handler broadcasts every event to all
 * locally-connected renderers and returns visible instances from LIST.
 *
 * The reason: a renderer's transport-level workspaceId is always the *local*
 * Craft Agents window's id (set by updateClientWorkspace), but remote-bridged
 * tabs are stamped with the *remote* server's workspaceId. A workspace-scoped
 * broadcast or LIST filter would silently drop those events because the two
 * ids never match. The renderer knows both ids and filters correctly.
 */

import { describe, it, expect, beforeEach, mock } from 'bun:test'
import type { RpcServer } from '@craft-agent/server-core/transport'
import type { HandlerDeps } from '../handler-deps'
import { RPC_CHANNELS, type BrowserInstanceInfo } from '@craft-agent/shared/protocol'
import { PrivateUnlockStore, PRIVATE_UNLOCK_TTL_MS } from '@craft-agent/server-core/sessions'
import { RemoteBrowserAuthorization } from '../../remote-browser-authorization'
import { AUTHORIZE_REMOTE_BROWSER } from '../../../shared/remote-browser'

mock.module('electron', () => ({
  ipcMain: { handle: () => {}, on: () => {} },
}))

type HandlerFn = (...args: unknown[]) => unknown
type Push = { channel: string; target: unknown; args: unknown[] }

interface Recorder {
  server: RpcServer
  handlers: Map<string, HandlerFn>
  pushes: Push[]
}

function makeServer(): Recorder {
  const handlers = new Map<string, HandlerFn>()
  const pushes: Push[] = []
  const server: RpcServer = {
    handle(channel, handler) {
      handlers.set(channel, handler as HandlerFn)
    },
    push(channel, target, ...args) {
      pushes.push({ channel, target, args })
    },
    async invokeClient() {},
    hasClientCapability() { return false },
    findClientsWithCapability() { return [] },
  }
  return { server, handlers, pushes }
}

function makeInstance(id: string, overrides?: Partial<BrowserInstanceInfo>): BrowserInstanceInfo {
  return {
    id,
    url: 'https://example.com',
    title: 'Example',
    favicon: null,
    isLoading: false,
    canGoBack: false,
    canGoForward: false,
    boundSessionId: null,
    ownerType: 'manual',
    ownerSessionId: null,
    isVisible: true,
    agentControlActive: false,
    themeColor: null,
    workspaceId: null,
    ...overrides,
  }
}

function makeDeps(opts: {
  instances: BrowserInstanceInfo[]
  captureStateCb?: (cb: (info: BrowserInstanceInfo) => void) => void
  captureRemovedCb?: (cb: (id: string) => void) => void
  captureInteractedCb?: (cb: (id: string) => void) => void
  operations?: Record<string, (...args: any[]) => unknown>
}): HandlerDeps {
  return {
    sessionManager: {
      waitForSessionsLoaded: async () => {},
      getSessionPrivacy: (id: string) => {
        if (id === 'private-session') return { isPrivate: true, workspaceId: 'private-workspace' }
        if (id === 'public-session') return { isPrivate: false, workspaceId: 'private-workspace' }
        return null
      },
    } as HandlerDeps['sessionManager'],
    platform: {
      appRootPath: '',
      resourcesPath: '',
      isPackaged: false,
      appVersion: '0.0.0-test',
      isDebugMode: false,
      logger: console,
      imageProcessor: {
        getMetadata: async () => null,
        process: async () => Buffer.from(''),
      },
    },
    windowManager: {} as HandlerDeps['windowManager'],
    browserPaneManager: {
      listInstances: () => opts.instances,
      getInstance: (id: string) => opts.instances.find(instance => instance.id === id),
      findInstanceByPageWebContentsId: (id: number) => opts.instances[id],
      onStateChange: (cb: (info: BrowserInstanceInfo) => void) => opts.captureStateCb?.(cb),
      onRemoved: (cb: (id: string) => void) => opts.captureRemovedCb?.(cb),
      onInteracted: (cb: (id: string) => void) => opts.captureInteractedCb?.(cb),
      ...opts.operations,
    } as unknown as NonNullable<HandlerDeps['browserPaneManager']>,
    oauthFlowStore: {} as HandlerDeps['oauthFlowStore'],
  }
}

describe('browser handler — workspace filtering', () => {
  let recorder: Recorder

  beforeEach(() => {
    recorder = makeServer()
  })

  describe('STATE_CHANGED broadcast target', () => {
    it('always broadcasts to all renderers (workspace-aware-filtering happens in the renderer)', async () => {
      let captured: ((info: BrowserInstanceInfo) => void) | null = null
      const { registerBrowserHandlers } = await import('../browser')
      registerBrowserHandlers(
        recorder.server,
        makeDeps({
          instances: [],
          captureStateCb: (cb) => { captured = cb },
        }),
      )

      expect(captured).not.toBeNull()
      // Workspace-stamped instance broadcasts to all (renderer will filter).
      captured!(makeInstance('b-ws', { workspaceId: 'ws-1' }))
      expect(recorder.pushes).toHaveLength(1)
      expect(recorder.pushes[0].target).toEqual({ to: 'all' })

      // Unbound instance also broadcasts to all.
      captured!(makeInstance('b-unbound', { workspaceId: null }))
      expect(recorder.pushes).toHaveLength(2)
      expect(recorder.pushes[1].target).toEqual({ to: 'all' })
    })
  })

  describe('REMOVED / INTERACTED stay broadcast-to-all', () => {
    it('REMOVED uses { to: "all" } even when the entry was workspace-scoped', async () => {
      let captured: ((id: string) => void) | null = null
      const { registerBrowserHandlers } = await import('../browser')
      registerBrowserHandlers(
        recorder.server,
        makeDeps({
          instances: [],
          captureRemovedCb: (cb) => { captured = cb },
        }),
      )

      captured!('b-removed')

      expect(recorder.pushes).toHaveLength(1)
      expect(recorder.pushes[0].target).toEqual({ to: 'all' })
      // Payload is id-only — workspaces that never saw the entry simply no-op.
      expect(recorder.pushes[0].args).toEqual(['b-removed'])
    })

    it('INTERACTED uses { to: "all" }', async () => {
      let captured: ((id: string) => void) | null = null
      const { registerBrowserHandlers } = await import('../browser')
      registerBrowserHandlers(
        recorder.server,
        makeDeps({
          instances: [],
          captureInteractedCb: (cb) => { captured = cb },
        }),
      )

      captured!('b-interacted')

      expect(recorder.pushes).toHaveLength(1)
      expect(recorder.pushes[0].target).toEqual({ to: 'all' })
    })
  })

  describe('LIST handler', () => {
    async function callListHandler(workspaceId: string | null): Promise<BrowserInstanceInfo[]> {
      const handler = recorder.handlers.get(RPC_CHANNELS.browserPane.LIST)!
      return await handler({ clientId: 'c1', workspaceId, webContentsId: null }) as BrowserInstanceInfo[]
    }

    it('returns ALL instances regardless of ctx.workspaceId (renderer filters)', async () => {
      // The server-side filter is intentionally absent: ctx.workspaceId is the
      // local Craft Agents window's workspace id, but remote-bridged tabs are
      // stamped with the remote server's workspace id. Filtering here would
      // hide those tabs. The renderer applies filterInstancesForWorkspace,
      // which accepts both ids.
      const instances = [
        makeInstance('local-tab', { workspaceId: 'local-ws' }),
        makeInstance('remote-tab', { workspaceId: 'remote-ws' }),
        makeInstance('unbound', { workspaceId: null }),
      ]
      const { registerBrowserHandlers } = await import('../browser')
      registerBrowserHandlers(recorder.server, makeDeps({ instances }))

      expect((await callListHandler('local-ws')).map((i) => i.id).sort()).toEqual([
        'local-tab',
        'remote-tab',
        'unbound',
      ])
      expect((await callListHandler(null)).map((i) => i.id).sort()).toEqual([
        'local-tab',
        'remote-tab',
        'unbound',
      ])
    })
  })
})

describe('browser handlers — Private access', () => {
  const channels = RPC_CHANNELS.browserPane
  const locked = { clientId: 'locked', workspaceId: 'private-workspace', webContentsId: 0 }
  const unlocked = { ...locked, clientId: 'unlocked' }
  const privatePane = makeInstance('private-pane', {
    ownerSessionId: 'private-session',
    url: 'https://example.com/private',
    title: 'Private fixture',
    favicon: 'https://example.com/private.png',
    themeColor: '#aabbcc',
  })
  const boundOnlyPane = makeInstance('bound-only', {
    boundSessionId: 'private-session',
  })
  const publicPane = makeInstance('public-pane', { ownerSessionId: 'public-session' })
  const unboundPane = makeInstance('unbound-pane')
  let recorder: Recorder
  let unlocks: PrivateUnlockStore
  let now: number
  let deps: HandlerDeps

  beforeEach(() => {
    recorder = makeServer()
    now = 0
    unlocks = new PrivateUnlockStore(() => now)
    unlocks.unlock(unlocked.clientId, 'private-workspace')
    // Another workspace's unlock never grants access to this pane.
    unlocks.unlock(locked.clientId, 'other-workspace')
    deps = makeDeps({ instances: [privatePane, boundOnlyPane, publicPane, unboundPane] })
    deps.privateUnlocks = unlocks
  })

  async function register(operations: Record<string, (...args: any[]) => unknown> = {}) {
    Object.assign(deps.browserPaneManager!, operations)
    const { registerBrowserHandlers } = await import('../browser')
    registerBrowserHandlers(recorder.server, deps)
  }

  it.each([
    [channels.DESTROY, 'destroyInstance', []],
    [channels.NAVIGATE, 'navigate', ['https://example.com']],
    [channels.GO_BACK, 'goBack', []],
    [channels.GO_FORWARD, 'goForward', []],
    [channels.RELOAD, 'reload', []],
    [channels.STOP, 'stop', []],
    [channels.FOCUS, 'focus', []],
    [channels.SNAPSHOT, 'getAccessibilitySnapshot', []],
    [channels.CLICK, 'clickElement', ['fixture']],
    [channels.FILL, 'fillElement', ['fixture', 'value']],
    [channels.SELECT, 'selectOption', ['fixture', 'option']],
    [channels.SCREENSHOT, 'screenshot', [{ format: 'png' }]],
    [channels.EVALUATE, 'evaluate', ['1']],
    [channels.SCROLL, 'scroll', ['down', 20]],
  ] as const)('%s checks the requesting connection before invoking %s', async (channel, method, args) => {
    const result = method === 'screenshot'
      ? { imageBuffer: Buffer.from('fixture'), imageFormat: 'png', metadata: {} }
      : undefined
    const operation = mock((..._args: unknown[]) => result)
    await register({ [method]: operation })
    const handle = recorder.handlers.get(channel)!

    await expect(handle(locked, privatePane.id, ...args)).rejects.toMatchObject({ code: 'PRIVATE_LOCKED' })
    await expect(handle(locked, boundOnlyPane.id, ...args)).rejects.toMatchObject({ code: 'PRIVATE_LOCKED' })
    expect(operation).not.toHaveBeenCalled()

    await handle(unlocked, privatePane.id, ...args)
    await handle(locked, publicPane.id, ...args)
    expect(operation.mock.calls).toEqual([[privatePane.id, ...args], [publicPane.id, ...args]])
  })

  it('omits locked panes and leaves LIST as a non-sliding check', async () => {
    await register()
    const list = recorder.handlers.get(channels.LIST)!

    expect(await list(locked)).toEqual([publicPane, unboundPane])
    now = PRIVATE_UNLOCK_TTL_MS - 1
    expect(await list(unlocked)).toEqual([privatePane, boundOnlyPane, publicPane, unboundPane])
    now++
    expect(await list(unlocked)).toEqual([publicPane, unboundPane])
  })

  it('waits for session metadata and refuses per-pane access if readiness rejects', async () => {
    let ready!: () => void
    deps.sessionManager.waitForSessionsLoaded = () => new Promise(resolve => { ready = resolve })
    const snapshot = mock(() => 'synthetic snapshot')
    await register({ getAccessibilitySnapshot: snapshot })
    const handle = recorder.handlers.get(channels.SNAPSHOT)!

    const pending = handle(locked, privatePane.id) as Promise<unknown>
    expect(ready).toBeFunction()
    expect(snapshot).not.toHaveBeenCalled()
    ready()
    await expect(pending).rejects.toMatchObject({ code: 'PRIVATE_LOCKED' })

    deps.sessionManager.waitForSessionsLoaded = async () => { throw new Error('fixture init failure') }
    await expect(handle(unlocked, privatePane.id)).rejects.toMatchObject({ code: 'PRIVATE_LOCKED' })
    await expect(recorder.handlers.get(channels.LIST)!(unlocked)).rejects.toMatchObject({ code: 'PRIVATE_LOCKED' })
    expect(snapshot).not.toHaveBeenCalled()
  })

  it('checks both associations when a pane has a different owner and binding', async () => {
    const mixedPane = { ...boundOnlyPane, ownerSessionId: 'public-session' }
    deps = makeDeps({ instances: [mixedPane] })
    deps.privateUnlocks = unlocks
    const focus = mock((_id: string) => {})
    await register({ focus })
    const handle = recorder.handlers.get(channels.FOCUS)!
    await expect(handle(locked, mixedPane.id)).rejects.toMatchObject({ code: 'PRIVATE_LOCKED' })
    expect(focus).not.toHaveBeenCalled()
    await handle(unlocked, mixedPane.id)
    expect(focus).toHaveBeenCalledWith(mixedPane.id)
  })

  it('slides an authorized pane operation for its own connection', async () => {
    await register({ getAccessibilitySnapshot: () => 'synthetic snapshot' })
    const snapshot = recorder.handlers.get(channels.SNAPSHOT)!
    now = PRIVATE_UNLOCK_TTL_MS - 1
    expect(await snapshot(unlocked, privatePane.id)).toBe('synthetic snapshot')
    now++
    await expect(snapshot(locked, privatePane.id)).rejects.toMatchObject({ code: 'PRIVATE_LOCKED' })
    expect(await snapshot(unlocked, privatePane.id)).toBe('synthetic snapshot')
  })

  it('guards launch using the sending pane identity', async () => {
    const launch = mock((_id: number, _payload: unknown) => ({ ok: true, handled: true }))
    await register({ handleEmptyStateLaunchFromRenderer: launch })
    const handle = recorder.handlers.get(channels.LAUNCH)!
    const payload = { route: 'sessions' }
    await expect(handle(locked, payload)).rejects.toMatchObject({ code: 'PRIVATE_LOCKED' })
    expect(launch).not.toHaveBeenCalled()
    expect(await handle(unlocked, payload)).toEqual({ ok: true, handled: true })
    expect(launch).toHaveBeenCalledWith(unlocked.webContentsId, payload)
  })

  it('guards creation that targets a private pane or session', async () => {
    const createInstance = mock((id?: string) => id ?? 'new-pane')
    const createForSession = mock((_id: string) => 'session-pane')
    await register({ createInstance, createForSession })
    const create = recorder.handlers.get(channels.CREATE)!
    const bind = { bindToSessionId: 'private-session', show: true }

    await expect(create(locked, privatePane.id)).rejects.toMatchObject({ code: 'PRIVATE_LOCKED' })
    await expect(create(locked, { id: privatePane.id })).rejects.toMatchObject({ code: 'PRIVATE_LOCKED' })
    await expect(create(locked, bind)).rejects.toMatchObject({ code: 'PRIVATE_LOCKED' })
    expect(createInstance).not.toHaveBeenCalled()
    expect(createForSession).not.toHaveBeenCalled()

    expect(await create(unlocked, privatePane.id)).toBe(privatePane.id)
    expect(await create(unlocked, { id: privatePane.id })).toBe(privatePane.id)
    expect(await create(unlocked, bind)).toBe('session-pane')
    expect(await create(locked, { bindToSessionId: 'public-session' })).toBe('session-pane')
    expect(await create(locked)).toBe('new-pane')
  })

  it('checks mirror LIST and per-pane access with a proof from the requesting viewer', async () => {
    const ownerId = `remote:${'a'.repeat(64)}:mirror-session`
    const mirroredPane = makeInstance('mirrored-pane', { ownerSessionId: ownerId })
    deps = makeDeps({ instances: [mirroredPane, publicPane] })
    deps.privateUnlocks = unlocks
    const auth = new RemoteBrowserAuthorization()
    deps.remoteBrowserAuthorization = auth
    recorder.server.hasClientCapability = (_clientId, name) => name === AUTHORIZE_REMOTE_BROWSER
    recorder.server.invokeClient = async (clientId, _channel, nonce, ids) => {
      expect(ids).toEqual([ownerId])
      if (clientId === 'authorized-remote') auth.confirm(2, nonce, ids)
      if (clientId === 'mismatched-sender') auth.confirm(3, nonce, ids)
      // A return value on the socket is insufficient by itself.
      return ids
    }
    const snapshot = mock((_id: string) => 'synthetic mirror snapshot')
    await register({ getAccessibilitySnapshot: snapshot })

    const view = { ...locked, webContentsId: 2 }
    const authorizedRemote = { ...view, clientId: 'authorized-remote' }
    const list = recorder.handlers.get(channels.LIST)!
    const read = recorder.handlers.get(channels.SNAPSHOT)!
    for (const ctx of [view, unlocked, { ...view, clientId: 'mismatched-sender' }]) {
      expect(await list(ctx)).toEqual([publicPane])
      await expect(read(ctx, mirroredPane.id)).rejects.toMatchObject({ code: 'PRIVATE_LOCKED' })
    }
    expect(snapshot).not.toHaveBeenCalled()
    expect(await list(authorizedRemote)).toEqual([mirroredPane, publicPane])
    expect(await read(authorizedRemote, mirroredPane.id)).toBe('synthetic mirror snapshot')

    recorder.server.invokeClient = async (_clientId, _channel, nonce, ids) => {
      auth.confirm(2, nonce, ids)
      mirroredPane.boundSessionId = 'private-session'
    }
    await expect(read(authorizedRemote, mirroredPane.id)).rejects.toMatchObject({ code: 'PRIVATE_LOCKED' })
    expect(snapshot).toHaveBeenCalledTimes(1)
  })
})
