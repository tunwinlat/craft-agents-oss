/**
 * Web UI HTTP handler and standalone server.
 *
 * The core logic lives in `createWebuiHandler()` which returns a web-standard
 * fetch handler `(Request) => Promise<Response>`. This handler can be:
 *
 * 1. **Embedded** — attached to the WsRpcServer's HTTPS server via the
 *    node-adapter so that HTTP and WSS share a single port.
 * 2. **Standalone** — wrapped in `Bun.serve()` via `startWebuiHttpServer()`
 *    for separate-port deployments or development.
 */

import { join, extname } from 'node:path'
import {
  RateLimiter,
  initPasswordHash,
  verifyPassword,
  createSessionToken,
  validateSession,
  buildSessionCookie,
  buildLogoutCookie,
} from './auth'
import { parseTrustedProxies, resolveClientKey } from './client-ip'
import { BodyTooLargeError, WEBUI_MAX_BODY_BYTES, readBodyTextWithLimit } from './body-limit'
import { getForwardedParam } from '../transport/forwarded'
import { CALLBACK_PAGE_HEADERS, OAUTH_RELAY_CALLBACK_URL, generateCallbackPage } from '@craft-agent/shared/auth'
import { WEB_OAUTH_CALLBACK_PATH } from './oauth-redirect'
import type { PlatformServices } from '../runtime/platform'
import type { IOAuthFlowStore } from '../handlers/oauth-flow-store-interface'
import type { ISessionManager } from '../handlers/session-manager-interface'

// ---------------------------------------------------------------------------
// MIME types for static file serving
// ---------------------------------------------------------------------------

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.webp': 'image/webp',
  '.map': 'application/json',
}

function getMimeType(path: string): string {
  return MIME_TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream'
}

function getForwardedValue(req: Request, key: 'proto' | 'host'): string | null {
  return getForwardedParam(req.headers.get('forwarded'), key)
}

function getRequestProto(req: Request): string {
  return req.headers.get('x-forwarded-proto')?.split(',')[0]?.trim()
    || getForwardedValue(req, 'proto')
    || new URL(req.url).protocol.replace(/:$/, '')
}

function getRequestHost(req: Request): string | null {
  return req.headers.get('x-forwarded-host')?.split(',')[0]?.trim()
    || getForwardedValue(req, 'host')
    || req.headers.get('host')
}

function formatHostWithPort(host: string, port: number): string {
  try {
    const parsed = new URL(`http://${host}`)
    const hostname = parsed.hostname.includes(':') ? `[${parsed.hostname}]` : parsed.hostname
    return `${hostname}:${port}`
  } catch {
    const withoutPort = host.replace(/:\d+$/, '')
    return `${withoutPort}:${port}`
  }
}

export function shouldUseSecureCookies(req: Request, secureCookies?: boolean): boolean {
  if (secureCookies != null) return secureCookies
  return getRequestProto(req) === 'https'
}

export interface ResolveWebSocketUrlOptions {
  publicWsUrl?: string
  wsProtocol: 'ws' | 'wss'
  wsPort: number
}

export function resolveWebSocketUrl(
  req: Request,
  { publicWsUrl, wsProtocol, wsPort }: ResolveWebSocketUrlOptions,
): string {
  if (publicWsUrl) return publicWsUrl

  const host = getRequestHost(req)
  if (host) {
    return `${getRequestProto(req) === 'https' ? 'wss' : wsProtocol}://${formatHostWithPort(host, wsPort)}`
  }

  return `${wsProtocol}://127.0.0.1:${wsPort}`
}

// ---------------------------------------------------------------------------
// Handler options (shared between embedded and standalone modes)
// ---------------------------------------------------------------------------

/** Dependencies for the /api/oauth/callback HTTP route (server-side OAuth completion). */
export interface OAuthCallbackDeps {
  flowStore: Pick<IOAuthFlowStore, 'getByState' | 'remove'>
  credManager: { exchangeAndStore: (...args: any[]) => Promise<any> }
  sessionManager: Pick<ISessionManager, 'completeAuthRequest' | 'completeAuthRequestsForSource'>
  pushSourcesChanged: (workspaceId: string) => void
}

export interface WebuiHandlerOptions {
  /** Path to built web UI dist/ directory. */
  webuiDir: string
  /**
   * Secret used to sign session JWTs. Keep it distinct from the RPC bearer token (see
   * `deriveWebuiSessionSecret`) and pass the login password separately.
   */
  secret: string
  /** Web UI login password. Falls back to `secret` for verification when unset. */
  password?: string
  /** Explicit Secure-cookie override. When unset, infer from the request / proxy headers. */
  secureCookies?: boolean
  /** Optional browser-facing WebSocket URL override for reverse-proxy deployments. */
  publicWsUrl?: string
  /** RPC WebSocket protocol used when building a browser-facing fallback URL. */
  wsProtocol: 'ws' | 'wss'
  /** RPC WebSocket port used when building a browser-facing fallback URL. */
  wsPort: number
  /** Health check function (injected from existing server handler). */
  getHealthCheck: () => { status: string }
  /** Logger. */
  logger: PlatformServices['logger']
  /** OAuth callback deps — when provided, enables /api/oauth/callback route. */
  oauthCallbackDeps?: OAuthCallbackDeps
  /**
   * This server's source-OAuth redirect URI (`CRAFT_WEBUI_PUBLIC_URL` + `/api/oauth/callback`).
   * The callback route only completes flows whose redirect URI is this one.
   */
  oauthCallbackUrl?: string
  /**
   * Trusted reverse-proxy addresses or CIDR blocks (`CRAFT_WEBUI_TRUSTED_PROXIES`). Login rate
   * limiting keys on the socket peer address; only when that peer is one of these does it key on
   * the right-most X-Forwarded-For entry that is not itself a trusted proxy. Throws on an invalid
   * entry. (Scheme/host headers used for cookies and URLs are not gated by this.)
   */
  trustedProxies?: string[]
}

/** Per-request connection details the HTTP server knows but a web `Request` does not carry. */
export interface WebuiRequestInfo {
  /** Socket peer address (Node `socket.remoteAddress`, Bun `server.requestIP(req)`). */
  remoteAddress?: string | null
}

/** A provider-supplied value made safe for one log line: OAuth error-code characters only, capped. */
function sanitizeForLog(value: string): string {
  return value.replace(/[^A-Za-z0-9_.-]/g, '?').slice(0, 64)
}

/** True when the Content-Type's media type is exactly application/json (parameters allowed). */
export function isJsonContentType(value: string | null): boolean {
  if (!value) return false
  return value.split(';')[0]!.trim().toLowerCase() === 'application/json'
}

// ---------------------------------------------------------------------------
// Handler factory — the core request handler
// ---------------------------------------------------------------------------

export interface WebuiHandler {
  /** Web-standard fetch handler; pass `info.remoteAddress` so login rate limiting is per client. */
  fetch: (req: Request, info?: WebuiRequestInfo) => Promise<Response>
  /** Call on shutdown to release timers. */
  dispose: () => void
  /** Inject OAuth callback deps after bootstrap (lazy wiring). */
  setOAuthCallbackDeps: (deps: OAuthCallbackDeps) => void
}

/**
 * Create a web-standard fetch handler for the WebUI.
 *
 * This handler can be used directly with `Bun.serve({ fetch })`,
 * or adapted for Node's HTTP server via `nodeHttpAdapter()`.
 */
export function createWebuiHandler(options: WebuiHandlerOptions): WebuiHandler {
  const {
    webuiDir,
    secret,
    password,
    secureCookies,
    publicWsUrl,
    wsProtocol,
    wsPort,
    getHealthCheck,
    logger,
    trustedProxies,
  } = options

  const rateLimiter = new RateLimiter(5, 60_000)
  const cleanupTimer = setInterval(() => rateLimiter.cleanup(), 120_000)

  const loginPassword = password || secret
  const trustedProxySet = parseTrustedProxies(trustedProxies ?? [])

  // Hash the login password at startup (async, but resolves before first auth attempt in practice)
  const passwordReady = initPasswordHash(loginPassword)

  /** Rate-limit key: the peer address, or the forwarded client address when the peer is a trusted proxy. */
  function getClientIp(req: Request, info?: WebuiRequestInfo): string {
    return resolveClientKey(info?.remoteAddress, req.headers.get('x-forwarded-for'), trustedProxySet)
  }

  async function fetch(req: Request, info?: WebuiRequestInfo): Promise<Response> {
    const url = new URL(req.url)
    const path = url.pathname
    const useSecureCookies = shouldUseSecureCookies(req, secureCookies)

    // ── Health endpoint (no auth) ──
    if (path === '/health') {
      const health = getHealthCheck()
      return Response.json(health, {
        status: health.status === 'ok' ? 200 : 503,
      })
    }

    // ── Login page (no auth) ──
    if (path === '/login' || path === '/login/') {
      const loginFile = Bun.file(join(webuiDir, 'login.html'))
      if (await loginFile.exists()) {
        return new Response(loginFile, {
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        })
      }
      return new Response('Login page not found', { status: 404 })
    }

    // ── Static assets that login page needs (no auth) ──
    if (path === '/favicon.ico' || path.startsWith('/login-assets/')) {
      const file = Bun.file(join(webuiDir, path))
      if (await file.exists()) {
        return new Response(file, {
          headers: { 'Content-Type': getMimeType(path) },
        })
      }
      return new Response('Not Found', { status: 404 })
    }

    // ── Auth endpoint ──
    if (path === '/api/auth' && req.method === 'POST') {
      // JSON only. A cross-site page can send text/plain (a CORS "simple" request) without a
      // preflight; refusing it before any rate-limit accounting means such requests cannot use up
      // the login budget. The login page sends application/json.
      if (!isJsonContentType(req.headers.get('content-type'))) {
        return Response.json({ error: 'Content-Type must be application/json' }, { status: 415 })
      }

      // Read and validate the body before any accounting: a slow or never-ending body must not
      // hold a rate-limit slot, and a malformed request is not a password guess. The read is
      // capped (413) so an oversized body is never buffered; the Node adapter enforces the same
      // cap for every route, this covers the standalone Bun server and other embedders.
      let body: { password?: unknown } | null
      try {
        body = JSON.parse(await readBodyTextWithLimit(req, WEBUI_MAX_BODY_BYTES)) as { password?: unknown } | null
      } catch (error) {
        if (error instanceof BodyTooLargeError) {
          return Response.json({ error: `Request body too large (limit ${error.limit} bytes)` }, { status: 413 })
        }
        return Response.json({ error: 'Invalid request body' }, { status: 400 })
      }

      if (!body?.password || typeof body.password !== 'string') {
        return Response.json({ error: 'Password is required' }, { status: 400 })
      }
      const password = body.password

      await passwordReady
      const ip = getClientIp(req, info)

      if (!rateLimiter.check(ip)) {
        logger.warn(`[webui] Rate limited auth attempt from ${ip}`)
        return Response.json(
          { error: 'Too many attempts. Try again later.' },
          { status: 429 },
        )
      }

      // check() reserved a global slot, held only around the password check: settle it on every
      // path, including a throw.
      let wrongPassword = false
      try {
        if (!await verifyPassword(password)) {
          wrongPassword = true
          logger.warn(`[webui] Failed auth attempt from ${ip}`)
          return Response.json({ error: 'Invalid credentials' }, { status: 401 })
        }

        const jwt = await createSessionToken(secret)
        logger.info(`[webui] Successful auth from ${ip}`)

        return Response.json({ ok: true }, {
          status: 200,
          headers: {
            'Set-Cookie': buildSessionCookie(jwt, useSecureCookies),
          },
        })
      } finally {
        if (wrongPassword) rateLimiter.recordFailure()
        else rateLimiter.release()
      }
    }

    // ── Logout endpoint ──
    if (path === '/api/auth/logout' && req.method === 'POST') {
      return new Response(null, {
        status: 204,
        headers: {
          'Set-Cookie': buildLogoutCookie(useSecureCookies),
        },
      })
    }

    // ── OAuth callback (no cookie auth: `state` is the proof) ──
    // The provider redirects here directly (#68). The session cookie is SameSite=Strict, so
    // it is not sent on this cross-site redirect and cannot bind the flow; what does is the
    // single-use, expiring, 128-bit+ `state` the server issued, plus the PKCE verifier only
    // the server holds (a code minted for another challenge fails the exchange). The flow
    // must also have been started for this route's redirect URI.
    // Completes the token exchange server-side and renders a fixed success/error page.
    if (path === WEB_OAUTH_CALLBACK_PATH && req.method === 'GET' && options.oauthCallbackDeps) {
      const code = url.searchParams.get('code')
      const state = url.searchParams.get('state')
      const error = url.searchParams.get('error')
      const errorDescription = url.searchParams.get('error_description')
      const flowStore = options.oauthCallbackDeps.flowStore

      // Only flows started for this route: this server's configured callback, or (until #70)
      // a Slack flow through the legacy relay, which forwards here with the inner state.
      const flow = state ? flowStore.getByState(state) : null
      const boundHere = !!flow && (
        (!!options.oauthCallbackUrl && flow.redirectUri === options.oauthCallbackUrl) ||
        (flow.provider === 'slack' && flow.redirectUri === OAUTH_RELAY_CALLBACK_URL)
      )

      if (error) {
        const errorMsg = errorDescription || error
        // Ending the flow with the provider's reason releases clients that joined it
        if (boundHere) flowStore.remove(state!, { success: false, error: errorMsg })
        // Provider text is attacker-controlled: log only a sanitized error code
        logger.warn(`[webui] OAuth callback error: ${sanitizeForLog(error)}`)
        return new Response(generateCallbackPage({ title: 'Authorization Failed', isSuccess: false, errorDetail: errorMsg }), {
          status: 200,
          headers: CALLBACK_PAGE_HEADERS,
        })
      }

      if (!code || !state) {
        return new Response(generateCallbackPage({ title: 'Authorization Failed', isSuccess: false, errorDetail: 'Missing code or state parameter' }), {
          status: 400,
          headers: CALLBACK_PAGE_HEADERS,
        })
      }

      if (!boundHere) {
        // Unknown, expired, already used, or started for another redirect (e.g. a desktop
        // loopback flow): nothing is exchanged and the flow, if any, is left alone
        logger.warn(`[webui] OAuth callback refused: ${flow ? 'flow not started for this callback' : 'unknown or expired state'}`)
        return new Response(generateCallbackPage({ title: 'Authorization Failed', isSuccess: false, errorDetail: 'This sign-in is unknown or has expired. Start it again from the app.' }), {
          status: 400,
          headers: CALLBACK_PAGE_HEADERS,
        })
      }

      try {
        const { completeOAuthFlow } = await import('../handlers/rpc/oauth')
        const result = await completeOAuthFlow({
          code,
          state,
          flowStore,
          credManager: options.oauthCallbackDeps.credManager as any,
          sessionManager: options.oauthCallbackDeps.sessionManager,
          pushSourcesChanged: options.oauthCallbackDeps.pushSourcesChanged,
          logger,
          // No clientId/workspaceId — HTTP callback skips ownership checks (state is auth)
        })

        if (result.success) {
          return new Response(generateCallbackPage({ title: 'Authorization Successful', isSuccess: true }), {
            status: 200,
            headers: CALLBACK_PAGE_HEADERS,
          })
        } else {
          return new Response(generateCallbackPage({ title: 'Authorization Failed', isSuccess: false, errorDetail: result.error }), {
            status: 200,
            headers: CALLBACK_PAGE_HEADERS,
          })
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Token exchange failed'
        logger.error(`[webui] OAuth callback failed: ${msg}`)
        return new Response(generateCallbackPage({ title: 'Authorization Failed', isSuccess: false, errorDetail: msg }), {
          status: 200,
          headers: CALLBACK_PAGE_HEADERS,
        })
      }
    }

    // ── Config endpoint (requires session cookie) ──
    if (path === '/api/config' && req.method === 'GET') {
      const configSession = await validateSession(req.headers.get('cookie'), secret)
      if (!configSession) {
        return Response.json({ error: 'Unauthorized' }, { status: 401 })
      }
      return Response.json({
        wsUrl: resolveWebSocketUrl(req, { publicWsUrl, wsProtocol, wsPort }),
      })
    }

    // Return the default workspace ID so the webui can include it in the WS handshake.
    // A deep link names its workspace by slug (`?ws=`, as the app writes it); that one wins when it exists.
    if (path === '/api/config/workspaces' && req.method === 'GET') {
      const configSession = await validateSession(req.headers.get('cookie'), secret)
      if (!configSession) {
        return Response.json({ error: 'Unauthorized' }, { status: 401 })
      }
      const { getActiveWorkspace, getWorkspaces } = await import('@craft-agent/shared/config/storage')
      const linkedSlug = url.searchParams.get('ws')
      const linked = linkedSlug ? getWorkspaces().find(w => w.slug === linkedSlug) : undefined
      const active = linked ?? getActiveWorkspace()
      return Response.json({
        defaultWorkspaceId: active?.id ?? null,
      })
    }

    // ── Everything below requires a valid session cookie ──
    const cookieHeader = req.headers.get('cookie')
    const session = await validateSession(cookieHeader, secret)

    if (!session) {
      const accept = req.headers.get('accept') ?? ''
      if (accept.includes('text/html') || path === '/' || path === '') {
        return Response.redirect('/login', 302)
      }
      return Response.json({ error: 'Unauthorized' }, { status: 401 })
    }


    // ── Serve SPA static files ──
    if (path !== '/') {
      const file = Bun.file(join(webuiDir, path))
      if (await file.exists()) {
        return new Response(file, {
          headers: { 'Content-Type': getMimeType(path) },
        })
      }
    }

    // SPA fallback — serve index.html for all non-file routes
    const indexFile = Bun.file(join(webuiDir, 'index.html'))
    if (await indexFile.exists()) {
      return new Response(indexFile, {
        headers: { 'Content-Type': 'text/html; charset=utf-8' },
      })
    }

    return new Response('Not Found', { status: 404 })
  }

  return {
    fetch,
    dispose: () => {
      clearInterval(cleanupTimer)
    },
    setOAuthCallbackDeps: (deps: OAuthCallbackDeps) => {
      options.oauthCallbackDeps = deps
    },
  }
}

// ---------------------------------------------------------------------------
// Standalone server (backwards-compatible, uses Bun.serve)
// ---------------------------------------------------------------------------

export interface WebuiHttpServerOptions extends WebuiHandlerOptions {
  /** Port to bind on. Use 0 for an ephemeral port in tests. */
  port: number
}

export async function startWebuiHttpServer(
  options: WebuiHttpServerOptions,
): Promise<{ port: number, stop: () => void }> {
  const { port, logger, ...handlerOpts } = options
  const handler = createWebuiHandler({ ...handlerOpts, logger })

  const server = Bun.serve({
    port,
    // Same general cap as the Node adapter: no Web UI route takes a large body.
    maxRequestBodySize: WEBUI_MAX_BODY_BYTES,
    fetch: (req, srv) => handler.fetch(req, { remoteAddress: srv.requestIP(req)?.address ?? null }),
  })

  const boundPort = server.port ?? port
  logger.info(`[webui] Web UI server listening on http://0.0.0.0:${boundPort}`)

  return {
    port: boundPort,
    stop: () => {
      handler.dispose()
      server.stop()
    },
  }
}
