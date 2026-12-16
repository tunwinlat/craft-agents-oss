import { RPC_CHANNELS, type BrowserPaneCreateOptions, type BrowserEmptyStateLaunchPayload } from '../../shared/types'
import type { BrowserScreenshotOptions } from '../browser-pane-manager'
import { pushTyped, type RequestContext, type RpcServer } from '@craft-agent/server-core/transport'
import {
  assertCanSeeSession, canSeeSession, privateLockedError,
  privateUnlocks as defaultPrivateUnlocks, sessionsLoaded,
} from '@craft-agent/server-core/sessions'
import { browserPaneSessionIds, isRemoteBrowserOwner, type BrowserPaneOwnership } from '@craft-agent/shared/protocol'
import type { HandlerDeps } from './handler-deps'

export const HANDLED_CHANNELS = [
  RPC_CHANNELS.browserPane.CREATE,
  RPC_CHANNELS.browserPane.DESTROY,
  RPC_CHANNELS.browserPane.LIST,
  RPC_CHANNELS.browserPane.NAVIGATE,
  RPC_CHANNELS.browserPane.GO_BACK,
  RPC_CHANNELS.browserPane.GO_FORWARD,
  RPC_CHANNELS.browserPane.RELOAD,
  RPC_CHANNELS.browserPane.STOP,
  RPC_CHANNELS.browserPane.FOCUS,
  RPC_CHANNELS.browserPane.LAUNCH,
  RPC_CHANNELS.browserPane.SNAPSHOT,
  RPC_CHANNELS.browserPane.CLICK,
  RPC_CHANNELS.browserPane.FILL,
  RPC_CHANNELS.browserPane.SELECT,
  RPC_CHANNELS.browserPane.SCREENSHOT,
  RPC_CHANNELS.browserPane.EVALUATE,
  RPC_CHANNELS.browserPane.SCROLL,
] as const

export function registerBrowserHandlers(server: RpcServer, deps: HandlerDeps): void {
  const {
    browserPaneManager, platform, sessionManager, remoteBrowserAuthorization,
    privateUnlocks = defaultPrivateUnlocks,
  } = deps
  if (!browserPaneManager) return

  async function waitForPrivacy(): Promise<void> {
    if (!await sessionsLoaded(sessionManager)) throw privateLockedError()
  }
  function localPrivacy(id: string) {
    return isRemoteBrowserOwner(id) ? null : sessionManager.getSessionPrivacy(id)
  }
  const authorizeRemote = (ctx: RequestContext, ids: string[]) =>
    remoteBrowserAuthorization?.authorize(server, ctx, ids)

  async function withVisiblePane<T>(
    ctx: RequestContext,
    read: () => BrowserPaneOwnership | undefined,
    operation: () => T,
  ): Promise<T> {
    await waitForPrivacy()
    const pane = read()
    const owners = browserPaneSessionIds(pane)
    const remoteIds = owners.filter(isRemoteBrowserOwner)
    if (remoteIds.length > 0) {
      const allowed = await authorizeRemote(ctx, remoteIds)
      const current = read()
      const currentOwners = browserPaneSessionIds(current)
      if (current !== pane || currentOwners.length !== owners.length ||
          currentOwners.some(id => !owners.includes(id)) || remoteIds.some(id => !allowed?.has(id))) {
        throw privateLockedError()
      }
    }
    for (const id of owners.filter(id => !isRemoteBrowserOwner(id))) {
      const ref = localPrivacy(id)
      if (!ref) throw privateLockedError()
      assertCanSeeSession(ctx, ref, privateUnlocks)
    }
    return operation()
  }
  const handlePane = <Args extends unknown[]>(
    channel: string,
    handler: (id: string, ...args: Args) => unknown,
  ): void => {
    server.handle(channel, (ctx, id: string, ...args: Args) =>
      withVisiblePane(ctx, () => browserPaneManager.getInstance(id), () => handler(id, ...args)))
  }

  server.handle(RPC_CHANNELS.browserPane.CREATE, async (ctx, input?: string | BrowserPaneCreateOptions) => {
    // Stamp the window with the requester's workspace so manual UI-opened
    // tabs stay scoped to the workspace where the user clicked. If
    // ctx.workspaceId is null (no workspace context — e.g. CLI / agent
    // harness), the window stays globally visible (legacy behavior).
    const workspaceId = ctx.workspaceId ?? null

    if (typeof input === 'string') {
      return withVisiblePane(ctx, () => browserPaneManager.getInstance(input),
        () => browserPaneManager.createInstance(input, { workspaceId }))
    }

    if (input?.bindToSessionId) {
      await waitForPrivacy()
      const sessionId = input.bindToSessionId
      const ref = localPrivacy(sessionId)
      if (!ref) throw privateLockedError()
      assertCanSeeSession(ctx, ref, privateUnlocks)
      return browserPaneManager.createForSession(sessionId, {
        show: input.show ?? false,
        workspaceId,
      })
    }

    if (input?.id) {
      return withVisiblePane(ctx, () => browserPaneManager.getInstance(input.id!),
        () => browserPaneManager.createInstance(input.id, { show: input.show, workspaceId }))
    }
    return browserPaneManager.createInstance(input?.id, { show: input?.show, workspaceId })
  })

  handlePane(RPC_CHANNELS.browserPane.DESTROY, (id) => {
    browserPaneManager.destroyInstance(id)
  })

  server.handle(RPC_CHANNELS.browserPane.LIST, async (ctx) => {
    await waitForPrivacy()
    const panes = browserPaneManager.listInstances()
    const remoteIds = [...new Set(panes.flatMap(browserPaneSessionIds).filter(isRemoteBrowserOwner))]
    const allowed = remoteIds.length ? await authorizeRemote(ctx, remoteIds) : undefined
    // Re-read after the remote round-trip so a closed or rebound pane cannot
    // inherit stale authorization. The renderer still filters workspace IDs.
    return (remoteIds.length ? browserPaneManager.listInstances() : panes).filter(pane =>
      browserPaneSessionIds(pane).every(id => {
        if (isRemoteBrowserOwner(id)) return allowed?.has(id) === true
        const ref = localPrivacy(id)
        return !!ref && canSeeSession(ctx, ref, privateUnlocks)
      }),
    )
  })

  handlePane(RPC_CHANNELS.browserPane.NAVIGATE, async (id, url: string) => {
    try {
      return await browserPaneManager.navigate(id, url)
    } catch (err) {
      platform.logger.error(`[browser-pane] navigate failed for ${id}:`, err)
      throw err
    }
  })

  handlePane(RPC_CHANNELS.browserPane.GO_BACK, async (id) => {
    try {
      return await browserPaneManager.goBack(id)
    } catch (err) {
      platform.logger.error(`[browser-pane] goBack failed for ${id}:`, err)
      throw err
    }
  })

  handlePane(RPC_CHANNELS.browserPane.GO_FORWARD, async (id) => {
    try {
      return await browserPaneManager.goForward(id)
    } catch (err) {
      platform.logger.error(`[browser-pane] goForward failed for ${id}:`, err)
      throw err
    }
  })

  handlePane(RPC_CHANNELS.browserPane.RELOAD, (id) => {
    browserPaneManager.reload(id)
  })

  handlePane(RPC_CHANNELS.browserPane.STOP, (id) => {
    browserPaneManager.stop(id)
  })

  handlePane(RPC_CHANNELS.browserPane.FOCUS, (id) => {
    browserPaneManager.focus(id)
  })

  server.handle(RPC_CHANNELS.browserPane.LAUNCH, (ctx, payload: BrowserEmptyStateLaunchPayload) =>
    withVisiblePane(ctx,
      () => ctx.webContentsId === null ? undefined : browserPaneManager.findInstanceByPageWebContentsId(ctx.webContentsId),
      () => browserPaneManager.handleEmptyStateLaunchFromRenderer(ctx.webContentsId!, payload),
    ))

  handlePane(RPC_CHANNELS.browserPane.SNAPSHOT, async (id) => {
    try {
      return await browserPaneManager.getAccessibilitySnapshot(id)
    } catch (err) {
      platform.logger.error(`[browser-pane] snapshot failed for ${id}:`, err)
      throw err
    }
  })

  handlePane(RPC_CHANNELS.browserPane.CLICK, async (id, ref: string) => {
    try {
      return await browserPaneManager.clickElement(id, ref)
    } catch (err) {
      platform.logger.error(`[browser-pane] click failed for ${id} ref=${ref}:`, err)
      throw err
    }
  })

  handlePane(RPC_CHANNELS.browserPane.FILL, async (id, ref: string, value: string) => {
    try {
      return await browserPaneManager.fillElement(id, ref, value)
    } catch (err) {
      platform.logger.error(`[browser-pane] fill failed for ${id} ref=${ref}:`, err)
      throw err
    }
  })

  handlePane(RPC_CHANNELS.browserPane.SELECT, async (id, ref: string, value: string) => {
    try {
      return await browserPaneManager.selectOption(id, ref, value)
    } catch (err) {
      platform.logger.error(`[browser-pane] select failed for ${id} ref=${ref}:`, err)
      throw err
    }
  })

  handlePane(RPC_CHANNELS.browserPane.SCREENSHOT, async (id, options?: BrowserScreenshotOptions) => {
    try {
      const result = await browserPaneManager.screenshot(id, options)
      return {
        base64: result.imageBuffer.toString('base64'),
        imageFormat: result.imageFormat,
        metadata: result.metadata,
      }
    } catch (err) {
      platform.logger.error(`[browser-pane] screenshot failed for ${id}:`, err)
      throw err
    }
  })

  handlePane(RPC_CHANNELS.browserPane.EVALUATE, async (id, expression: string) => {
    try {
      return await browserPaneManager.evaluate(id, expression)
    } catch (err) {
      platform.logger.error(`[browser-pane] evaluate failed for ${id}:`, err)
      throw err
    }
  })

  handlePane(RPC_CHANNELS.browserPane.SCROLL, async (id, direction: string, amount?: number) => {
    const validDirections = ['up', 'down', 'left', 'right']
    if (!validDirections.includes(direction)) {
      throw new Error(`Invalid scroll direction: ${direction}`)
    }
    try {
      return await browserPaneManager.scroll(id, direction as 'up' | 'down' | 'left' | 'right', amount)
    } catch (err) {
      platform.logger.error(`[browser-pane] scroll failed for ${id}:`, err)
      throw err
    }
  })

  // Forward browser events to all locally-connected renderers. Workspace
  // isolation is enforced renderer-side (filterInstancesForWorkspace), which
  // handles both the local workspace id and the remote-mirror workspace id.
  //
  // We can't route STATE_CHANGED to `{ to: 'workspace', workspaceId }` here
  // because the broadcast routing uses the client's transport-level workspaceId
  // (the local Craft Agents window's id, set by `updateClientWorkspace`),
  // while remote-bridged instances are stamped with the remote server's
  // workspaceId. The two never match, so a workspace-targeted broadcast would
  // silently fail to reach the renderer. Broadcast to all + filter in the
  // renderer is the contract that actually works in both local-only and
  // remote-mirror deployments.
  browserPaneManager.onStateChange((info) => {
    pushTyped(server, RPC_CHANNELS.browserPane.STATE_CHANGED, { to: 'all' }, info)
  })

  browserPaneManager.onRemoved((id) => {
    pushTyped(server, RPC_CHANNELS.browserPane.REMOVED, { to: 'all' }, id)
  })

  browserPaneManager.onInteracted((id) => {
    pushTyped(server, RPC_CHANNELS.browserPane.INTERACTED, { to: 'all' }, id)
  })
}
