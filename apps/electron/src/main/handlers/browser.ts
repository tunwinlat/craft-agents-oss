import { RPC_CHANNELS, type BrowserPaneCreateOptions, type BrowserEmptyStateLaunchPayload } from '../../shared/types'
import type { BrowserScreenshotOptions } from '../browser-pane-manager'
import { pushTyped, type RequestContext, type RpcServer } from '@craft-agent/server-core/transport'
import {
  assertCanSeeSession, canSeeSession, privateLockedError,
  privateUnlocks as defaultPrivateUnlocks, sessionsLoaded,
} from '@craft-agent/server-core/sessions'
import type { BrowserInstanceInfo } from '@craft-agent/shared/protocol'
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
  const { browserPaneManager, platform, sessionManager, privateUnlocks = defaultPrivateUnlocks } = deps
  if (!browserPaneManager) return

  type PaneOwnership = Pick<BrowserInstanceInfo, 'ownerSessionId' | 'boundSessionId'>
  function paneSessionIds(pane: PaneOwnership | undefined): string[] {
    return Array.from(new Set([pane?.ownerSessionId, pane?.boundSessionId].filter((id): id is string => !!id)))
  }
  async function waitForPrivacy(): Promise<void> {
    if (!await sessionsLoaded(sessionManager)) throw privateLockedError()
  }
  function assertPaneVisible(ctx: RequestContext, pane: PaneOwnership | undefined): void {
    for (const id of paneSessionIds(pane)) {
      assertCanSeeSession(ctx, sessionManager.getSessionPrivacy(id), privateUnlocks)
    }
  }
  const handlePane = <Args extends unknown[]>(
    channel: string,
    handler: (id: string, ...args: Args) => unknown,
  ): void => {
    server.handle(channel, async (ctx, id: string, ...args: Args) => {
      await waitForPrivacy()
      assertPaneVisible(ctx, browserPaneManager.getInstance(id))
      return handler(id, ...args)
    })
  }

  server.handle(RPC_CHANNELS.browserPane.CREATE, async (ctx, input?: string | BrowserPaneCreateOptions) => {
    // Stamp the window with the requester's workspace so manual UI-opened
    // tabs stay scoped to the workspace where the user clicked. If
    // ctx.workspaceId is null (no workspace context — e.g. CLI / agent
    // harness), the window stays globally visible (legacy behavior).
    const workspaceId = ctx.workspaceId ?? null

    if (typeof input === 'string') {
      await waitForPrivacy()
      assertPaneVisible(ctx, browserPaneManager.getInstance(input))
      return browserPaneManager.createInstance(input, { workspaceId })
    }

    if (input?.bindToSessionId) {
      await waitForPrivacy()
      const sessionId = input.bindToSessionId
      assertCanSeeSession(ctx, sessionManager.getSessionPrivacy(sessionId), privateUnlocks)
      return browserPaneManager.createForSession(sessionId, {
        show: input.show ?? false,
        workspaceId,
        // The page can outlive its binding. Reusing it for another session
        // would replace the private owner and expose the existing page.
        canReuseManual: (pane) => paneSessionIds(pane).every(
          id => id === sessionId || !sessionManager.getSessionPrivacy(id)?.isPrivate,
        ),
      })
    }

    if (input?.id) {
      await waitForPrivacy()
      assertPaneVisible(ctx, browserPaneManager.getInstance(input.id))
    }
    return browserPaneManager.createInstance(input?.id, { show: input?.show, workspaceId })
  })

  handlePane(RPC_CHANNELS.browserPane.DESTROY, (id) => {
    browserPaneManager.destroyInstance(id)
  })

  server.handle(RPC_CHANNELS.browserPane.LIST, async (ctx) => {
    await waitForPrivacy()
    // Workspace isolation is enforced renderer-side
    // (filterInstancesForWorkspace), which knows BOTH the local workspace id
    // and the remote-mirror workspace id for the active workspace. A server-
    // side filter on ctx.workspaceId would miss remote-stamped tabs because
    // ctx.workspaceId is always the local id (set by updateClientWorkspace).
    return browserPaneManager.listInstances().filter(pane =>
      paneSessionIds(pane).every(id => {
        const ref = sessionManager.getSessionPrivacy(id)
        return !ref || canSeeSession(ctx, ref, privateUnlocks)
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

  server.handle(RPC_CHANNELS.browserPane.LAUNCH, async (ctx, payload: BrowserEmptyStateLaunchPayload) => {
    await waitForPrivacy()
    if (ctx.webContentsId !== null) {
      assertPaneVisible(ctx, browserPaneManager.findInstanceByPageWebContentsId(ctx.webContentsId))
    }
    try {
      return await browserPaneManager.handleEmptyStateLaunchFromRenderer(ctx.webContentsId!, payload)
    } catch (err) {
      platform.logger.error('[browser-pane] empty-state launch IPC failed:', err)
      throw err
    }
  })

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
