import { randomUUID } from 'node:crypto'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import { getWorkspaceByNameOrId } from '@craft-agent/shared/config'
import { loadSource, loadWorkspaceSources, getSourceCredentialManager, type LoadedSource } from '@craft-agent/shared/sources'
import { createPendingFlow, SlackSignInUnavailableError, type OAuthFlowWaiter, type PendingOAuthFlow, type PreparedOAuthFlow } from '@craft-agent/shared/auth'
import { pushTyped, type RpcServer } from '@craft-agent/server-core/transport'
import type { HandlerDeps } from '../handler-deps'
import { resolveOAuthCallbackUrl } from './oauth-callback-url'
import type { IOAuthFlowStore } from '../oauth-flow-store-interface'
import type { ISessionManager } from '../session-manager-interface'

export const HANDLED_CHANNELS = [
  RPC_CHANNELS.oauth.START,
  RPC_CHANNELS.oauth.COMPLETE,
  RPC_CHANNELS.oauth.CANCEL,
  RPC_CHANNELS.oauth.STATUS,
  RPC_CHANNELS.oauth.REVOKE,
] as const

/**
 * Complete an OAuth flow: validate state, exchange code for tokens, store credentials.
 *
 * Shared between the `oauth:complete` RPC handler (called by Electron) and the
 * `/api/oauth/callback` HTTP route (called by the relay for WebUI).
 *
 * A successful sign-in answers every session in the workspace that is waiting on the
 * source, not just the one whose card started the flow.
 *
 * @param opts.clientId - RPC client ID (for ownership validation). Omit for HTTP callback.
 * @param opts.workspaceId - Workspace ID (for ownership validation). Omit for HTTP callback.
 */
export async function completeOAuthFlow(opts: {
  code: string
  state: string
  flowStore: Pick<IOAuthFlowStore, 'getByState' | 'remove'>
  credManager: { exchangeAndStore(...args: any[]): Promise<any> }
  sessionManager: Pick<ISessionManager, 'completeAuthRequest' | 'completeAuthRequestsForSource'>
  pushSourcesChanged: (workspaceId: string) => void
  logger: { info(msg: string): void; }
  clientId?: string
  workspaceId?: string | null
}): Promise<{ success: boolean; error?: string; email?: string }> {
  const { code, state, flowStore, credManager, sessionManager, pushSourcesChanged, logger } = opts

  const flow = flowStore.getByState(state)
  if (!flow) throw new Error('Unknown or expired OAuth flow')

  // When called via RPC, enforce ownership. HTTP callbacks skip this (state is sufficient auth).
  if (opts.clientId !== undefined) {
    if (flow.ownerClientId !== opts.clientId) throw new Error('OAuth flow owned by different client')
  }
  if (opts.workspaceId != null) {
    if (flow.workspaceId !== opts.workspaceId) throw new Error('Workspace mismatch')
  }

  // Single use: claim the flow before the async exchange so a second completion with the
  // same state (a replayed callback) can't start another exchange while this one runs.
  if (flow.completing) throw new Error('OAuth flow is already being completed')
  flow.completing = true

  let result: { success: boolean; error?: string; email?: string }
  try {
    result = await credManager.exchangeAndStore(flow.source, flow.provider, {
      code,
      codeVerifier: flow.codeVerifier,
      tokenEndpoint: flow.tokenEndpoint,
      clientId: flow.clientId,
      clientSecret: flow.clientSecret,
      redirectUri: flow.redirectUri,
      resource: flow.resource,
    })
  } catch (err) {
    // End the flow anyway so clients waiting on it stop waiting
    flowStore.remove(state, { success: false, error: err instanceof Error ? err.message : String(err) })
    throw err
  }

  // Ending the flow is how clients that joined it learn the result
  flowStore.remove(state, { success: result.success, error: result.error, email: result.email })

  if (result.success) {
    // The cards that started or joined the flow count even if their session forgot the request
    const boundRequests = [flow, ...(flow.waiters ?? [])].flatMap(({ sessionId, authRequestId }) =>
      sessionId && authRequestId ? [{ sessionId, authRequestId }] : [],
    )
    const resumed = await sessionManager.completeAuthRequestsForSource(
      flow.workspaceId, flow.sourceSlug, { email: result.email }, boundRequests,
    )
    if (resumed.length > 1) logger.info(`[OAuth] ${flow.sourceSlug} sign-in answered ${resumed.length} sessions`)
  } else if (flow.sessionId && flow.authRequestId) {
    // A failed exchange fails only the card that started the flow; cards that joined it
    // stay pending so the user can try again
    await sessionManager.completeAuthRequest(flow.sessionId, {
      requestId: flow.authRequestId,
      sourceSlug: flow.sourceSlug,
      success: false,
      error: result.error,
    })
  }

  // Push source status update to all clients in this workspace
  pushSourcesChanged(flow.workspaceId)

  logger.info(`[OAuth] Flow complete for ${flow.sourceSlug} (success=${result.success})`)
  return result
}

/**
 * Where the provider will send the user back, for a "register this redirect URI" hint:
 * `redirectUri` is byte-identical to the `redirect_uri` sent to the provider, and
 * `registerRedirectUri` is true only when the user registers it in their own OAuth app
 * (not for MCP / OAuth discovery, which register themselves, or built-in clients).
 */
export interface OAuthRedirectHint {
  redirectUri: string
  registerRedirectUri: boolean
}

/**
 * A sign-in that can never start in this build (Slack without a Slack app) fails the card
 * that asked for it, so the card shows why instead of a button that does nothing.
 * Other start errors may be transient and leave the card pending for a retry.
 */
export async function failAuthRequestIfSignInUnavailable(
  err: unknown,
  request: { sourceSlug: string; sessionId?: string; authRequestId?: string },
  sessionManager: Pick<ISessionManager, 'completeAuthRequest'>,
): Promise<void> {
  if (!(err instanceof SlackSignInUnavailableError)) return
  if (!request.sessionId || !request.authRequestId) return
  await sessionManager.completeAuthRequest(request.sessionId, {
    requestId: request.authRequestId,
    sourceSlug: request.sourceSlug,
    success: false,
    error: err.message,
  }).catch(() => {})
}

/** What oauth:start answers: a new flow to open in the browser, or the live one to wait on. */
export type OAuthStartResponse =
  | ({ joined: true; flowId: string; expiresInMs: number } & OAuthRedirectHint)
  | ({ authUrl: string; state: string; flowId: string; expiresInMs: number } & OAuthRedirectHint)

/** Whether the user registers this flow's redirect URI in an OAuth app of their own. */
export function userRegistersRedirectUri(flow: Pick<PendingOAuthFlow, 'provider' | 'source'>): boolean {
  const api = flow.source.config.api
  switch (flow.provider) {
    case 'google': return true
    case 'microsoft': return !!api?.microsoftOAuthClientId
    case 'generic': return !!api?.oauth
    default: return false
  }
}

function redirectHint(flow: PendingOAuthFlow): OAuthRedirectHint {
  return { redirectUri: flow.redirectUri, registerRedirectUri: userRegistersRedirectUri(flow) }
}

/**
 * Start a sign-in for a source, or join the live one: single flight per (workspace, source),
 * so parallel sessions that need the same sign-in share one flow. A caller that arrives while
 * it is live gets `{ joined: true }`, opens nothing, and polls oauth:status until it ends.
 * Exported for tests; the oauth:start handler resolves the workspace and source first.
 */
export function createOAuthFlowStarter(deps: {
  flowStore: IOAuthFlowStore
  prepare: (source: LoadedSource, options: { callbackPort?: number; callbackUrl?: string }) => Promise<PreparedOAuthFlow>
  logger: { info(msg: string): void }
  /** The Web UI's OAuth callback on its configured public origin; unset when there is none */
  webCallbackUrl?: string
}) {
  const { flowStore, prepare, logger, webCallbackUrl } = deps
  // Starts still preparing their flow (MCP discovery is a network round trip), so a second
  // start for the same source waits for that flow instead of racing it with another
  const preparing = new Map<string, Promise<unknown>>()

  return async function startOAuthFlow(request: {
    workspaceId: string
    clientId: string
    source: LoadedSource
    sourceSlug: string
    callbackPort?: number
    callbackUrl?: string
    sessionId?: string
    authRequestId?: string
    /** The client can wait on a live flow (older clients always get their own) */
    joinLive?: boolean
    /** Replace the live flow, e.g. after its sign-in window was lost */
    restart?: boolean
    /** The caller is a Web UI (session-cookie) connection */
    fromBrowser?: boolean
  }): Promise<OAuthStartResponse> {
    const { workspaceId, clientId, source, sourceSlug, sessionId, authRequestId, restart } = request
    // Where the provider sends the code: the desktop loopback, or this server's configured
    // Web UI callback. Refused before anything else when neither applies.
    const callbackUrl = resolveOAuthCallbackUrl(request.callbackUrl, webCallbackUrl, { fromBrowser: request.fromBrowser })

    const key = `${workspaceId}\u0000${sourceSlug}`
    if (request.joinLive && !restart) {
      // Only yield when there is something to wait for: until this start registers its own
      // preparation below, a concurrent start must not slip past this check too
      const pending = preparing.get(key)
      if (pending) await pending.catch(() => {})
      const live = flowStore.getLiveForSource(workspaceId, sourceSlug)
      if (live) {
        flowStore.join(live.state, { clientId, sessionId, authRequestId })
        logger.info(`[OAuth] Joined live flow for ${sourceSlug} (flow=${live.flowId}, waiters=${live.waiters.length})`)
        return { joined: true, flowId: live.flowId, expiresInMs: live.expiresAt - Date.now(), ...redirectHint(live) }
      }
    }

    const preparation = (async () => {
      const prepared = await prepare(source, { callbackPort: request.callbackPort, callbackUrl })

      // Starting over ends the live flow; its cards carry over so they complete with the new one
      let waiters: OAuthFlowWaiter[] = []
      const replaced = restart ? flowStore.getLiveForSource(workspaceId, sourceSlug) : null
      if (replaced) {
        flowStore.remove(replaced.state, { success: false, error: 'The sign-in was restarted.' })
        waiters = [{ clientId: replaced.ownerClientId, sessionId: replaced.sessionId, authRequestId: replaced.authRequestId }, ...replaced.waiters]
          .filter(w => w.sessionId && w.authRequestId && !(w.sessionId === sessionId && w.authRequestId === authRequestId))
      }

      const flow = createPendingFlow({
        flowId: randomUUID(),
        state: prepared.state,
        codeVerifier: prepared.codeVerifier,
        redirectUri: prepared.redirectUri,
        source,
        clientId: prepared.clientId,
        clientSecret: prepared.clientSecret,
        tokenEndpoint: prepared.tokenEndpoint,
        resource: prepared.resource,
        provider: prepared.provider,
        ownerClientId: clientId,
        workspaceId,
        sourceSlug,
        sessionId,
        authRequestId,
        waiters,
      })
      flowStore.store(flow)
      logger.info(`[OAuth] Flow ${replaced ? 'restarted' : 'started'} for ${sourceSlug} (flow=${flow.flowId})`)
      return { flow, authUrl: prepared.authUrl }
    })()

    preparing.set(key, preparation)
    try {
      const { flow, authUrl } = await preparation
      return { authUrl, state: flow.state, flowId: flow.flowId, expiresInMs: flow.expiresAt - Date.now(), ...redirectHint(flow) }
    } finally {
      if (preparing.get(key) === preparation) preparing.delete(key)
    }
  }
}

export function registerOAuthHandlers(server: RpcServer, deps: HandlerDeps): void {
  const log = deps.platform.logger
  const flowStore = deps.oauthFlowStore
  const credManager = getSourceCredentialManager()
  const startOAuthFlow = createOAuthFlowStarter({
    flowStore,
    prepare: (source, options) => credManager.prepareOAuth(source, options),
    logger: log,
    webCallbackUrl: deps.webOAuthCallbackUrl,
  })

  // ── oauth:start ──────────────────────────────────────────────
  server.handle(RPC_CHANNELS.oauth.START, async (ctx, args: {
    sourceSlug: string
    callbackPort?: number
    callbackUrl?: string
    sessionId?: string
    authRequestId?: string
    joinLive?: boolean
    restart?: boolean
  }) => {
    const { sourceSlug } = args

    if (!ctx.workspaceId) {
      throw new Error('No workspace bound to this client')
    }

    const workspace = getWorkspaceByNameOrId(ctx.workspaceId)
    if (!workspace) {
      throw new Error(`Workspace not found: ${ctx.workspaceId}`)
    }

    const source = loadSource(workspace.rootPath, sourceSlug)
    if (!source) {
      throw new Error(`Source not found: ${sourceSlug}`)
    }

    try {
      return await startOAuthFlow({ ...args, workspaceId: ctx.workspaceId, clientId: ctx.clientId, source, fromBrowser: ctx.authenticatedByCookie === true })
    } catch (err) {
      await failAuthRequestIfSignInUnavailable(err, args, deps.sessionManager)
      throw err
    }
  })

  // ── oauth:complete ───────────────────────────────────────────
  server.handle(RPC_CHANNELS.oauth.COMPLETE, async (ctx, args: {
    flowId: string
    code: string
    state: string
  }) => {
    const { flowId, code, state } = args

    // Validate flowId match before delegating
    const flow = flowStore.getByState(state)
    if (!flow) throw new Error('Unknown or expired OAuth flow')
    if (flow.flowId !== flowId) throw new Error('Flow ID mismatch')

    return completeOAuthFlow({
      code,
      state,
      flowStore,
      credManager,
      sessionManager: deps.sessionManager,
      pushSourcesChanged: (workspaceId) => {
        const ws = getWorkspaceByNameOrId(workspaceId)
        const sources = ws ? loadWorkspaceSources(ws.rootPath) : []
        pushTyped(server, RPC_CHANNELS.sources.CHANGED, { to: 'workspace', workspaceId }, workspaceId, sources)
      },
      logger: log,
      clientId: ctx.clientId,
      workspaceId: ctx.workspaceId,
    })
  })

  // ── oauth:cancel ─────────────────────────────────────────────
  server.handle(RPC_CHANNELS.oauth.CANCEL, async (ctx, args: {
    flowId: string
    state: string
    /** Why the owner gave up (provider error, timeout) — reported to clients that joined */
    error?: string
  }) => {
    const { flowId, state, error } = args
    const flow = flowStore.getByState(state)
    if (flow && flow.flowId === flowId && flow.ownerClientId === ctx.clientId) {
      flowStore.remove(state, error ? { success: false, error } : undefined)
      log.info(`[OAuth] Flow cancelled for ${flow.sourceSlug}`)
    }
  })

  // ── oauth:status ─────────────────────────────────────────────
  // Polled by clients that joined a flow: still live, or how it ended.
  server.handle(RPC_CHANNELS.oauth.STATUS, async (ctx, args: { flowId: string }) => {
    if (!ctx.workspaceId) {
      throw new Error('No workspace bound to this client')
    }
    return flowStore.getStatus(args.flowId, ctx.workspaceId)
  })

  // ── oauth:revoke ─────────────────────────────────────────────
  server.handle(RPC_CHANNELS.oauth.REVOKE, async (ctx, args: {
    sourceSlug: string
  }) => {
    const { sourceSlug } = args

    if (!ctx.workspaceId) {
      throw new Error('No workspace bound to this client')
    }

    const workspace = getWorkspaceByNameOrId(ctx.workspaceId)
    if (!workspace) {
      throw new Error(`Workspace not found: ${ctx.workspaceId}`)
    }

    const source = loadSource(workspace.rootPath, sourceSlug)
    if (!source) {
      throw new Error(`Source not found: ${sourceSlug}`)
    }

    await credManager.delete(source)
    credManager.markSourceNeedsReauth(source, 'Signed out by user')

    // Push source status update
    const revokeSources = loadWorkspaceSources(workspace.rootPath)
    pushTyped(server, RPC_CHANNELS.sources.CHANGED, { to: 'workspace', workspaceId: ctx.workspaceId }, ctx.workspaceId, revokeSources)

    log.info(`[OAuth] Revoked credentials for ${sourceSlug}`)
    return { success: true }
  })
}
