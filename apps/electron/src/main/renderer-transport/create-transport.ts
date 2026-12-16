/**
 * Build the connection a window's renderer talks through. This is what the preload used to
 * build for itself; it now runs in main, once per webContents.
 *
 * - Thin client (CRAFT_SERVER_URL set): one WsRpcClient to the remote server.
 * - Otherwise: a RoutedClient over the embedded local server plus, when the window's workspace
 *   is remote, a client for the remote server. Switching workspace swaps that client.
 *
 * Secrets (server tokens) are read here and stay here.
 */

import { LOCAL_CLIENT_CAPABILITIES, CLIENT_BROWSER_INVOKE } from '@craft-agent/server-core/transport'
import type { RemoteServerConfig } from '@craft-agent/core/types'
import { WsRpcClient, type WsRpcClientOptions } from '../../transport/client'
import { RoutedClient } from '../../transport/routed-client'
import { AUTHORIZE_REMOTE_BROWSER } from '../../shared/remote-browser'
import {
  registerBaseCapabilities,
  registerRemoteBrowserAuthorization,
  registerRemoteBrowserInvoke,
  type CapabilityDeps,
} from './capabilities'
import type { TransportHandle } from './types'

export interface CreateTransportDeps {
  /** Usually `process.env`. Read at call time, so a window opened later sees later changes. */
  env: Record<string, string | undefined>
  /** The embedded server's port and token, or null when there is none (yet). */
  getLocalServer(): { port: number; token: string } | null
  /** The workspace this window shows; '' when none. */
  getWorkspaceId(webContentsId: number): string
  /** The remote server behind this window's workspace, if it is a remote workspace. */
  getRemoteServer(webContentsId: number): RemoteServerConfig | null
  capabilities: CapabilityDeps
  /** Override in tests; defaults to `new WsRpcClient`. */
  createWsClient?: (url: string, options: WsRpcClientOptions) => WsRpcClient
}

function isLoopbackWs(url: string): boolean {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'ws:' &&
      (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]')
  } catch {
    return false
  }
}

/**
 * In main, the global `WebSocket` goes through the app's global network dispatcher (the proxy
 * settings, see network-proxy.ts), which the renderer's WebSocket never did for loopback. Connect
 * to the local server with `ws` so it is always direct.
 */
export function loopbackWebSocket(url: string): WebSocket | undefined {
  if (!isLoopbackWs(url)) return undefined
  const { WebSocket: NodeWebSocket } = require('ws') as typeof import('ws')
  return new NodeWebSocket(url) as unknown as WebSocket
}

/** Throws with a user-readable message when the configuration is unusable. */
export function createTransport(webContentsId: number, deps: CreateTransportDeps): TransportHandle {
  const makeClient = deps.createWsClient ??
    ((url, options) => new WsRpcClient(url, { webSocketFactory: loopbackWebSocket, ...options }))
  const serverUrl = deps.env.CRAFT_SERVER_URL

  if (serverUrl) {
    // ── Thin-client mode ────────────────────────────────────────────────
    // Single WsRpcClient connected directly to the remote server; every channel goes there.
    const token = deps.env.CRAFT_SERVER_TOKEN ?? ''

    // Block unencrypted ws:// to non-localhost servers: the token would go out in cleartext
    const parsed = new URL(serverUrl)
    const isLocalhost = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' ||
      parsed.hostname === '::1' || parsed.hostname === '[::1]'
    if (parsed.protocol === 'ws:' && !isLocalhost) {
      throw new Error(
        `Refusing to connect to remote server over unencrypted ws://. ` +
        `Use wss:// (TLS) for non-localhost connections. ` +
        `Set CRAFT_RPC_TLS_CERT/KEY on the server to enable TLS.`,
      )
    }

    // Workspace ID is optional: if missing, the renderer shows a workspace picker
    const workspaceId = deps.env.CRAFT_WORKSPACE_ID || deps.getWorkspaceId(webContentsId) || undefined

    const wsClient = makeClient(serverUrl, {
      token,
      workspaceId,
      webContentsId,
      autoReconnect: true,
      mode: 'remote',
      clientCapabilities: [...LOCAL_CLIENT_CAPABILITIES],
      // The user configured this exact server. A self-signed or private-CA certificate has always
      // been accepted for it: the renderer's socket relied on main's `certificate-error` handler
      // for CRAFT_SERVER_URL (index.ts), which no longer applies now that the socket is in main.
      tlsRejectUnauthorized: false,
    })
    registerBaseCapabilities(wsClient, webContentsId, deps.capabilities)
    registerRemoteBrowserInvoke(wsClient, serverUrl, undefined, deps.capabilities)
    wsClient.connect()

    return {
      client: wsClient,
      isClientOnly: true,
      onAvailabilityMayChange: (callback) => wsClient.onConnectionStateChanged(() => callback()),
      destroy: () => wsClient.destroy(),
    }
  }

  // ── Normal mode ─────────────────────────────────────────────────────────
  // RoutedClient sends LOCAL_ONLY channels to the local server and the rest to whichever
  // server owns the workspace (local or remote).
  const local = deps.getLocalServer()
  if (!local) throw new Error('The local server is not running')
  const workspaceId = deps.getWorkspaceId(webContentsId)

  const localClient = makeClient(`ws://127.0.0.1:${local.port}`, {
    token: local.token,
    workspaceId,
    webContentsId,
    autoReconnect: true,
    mode: 'local',
    clientCapabilities: [
      ...LOCAL_CLIENT_CAPABILITIES.filter(capability => capability !== CLIENT_BROWSER_INVOKE),
      AUTHORIZE_REMOTE_BROWSER,
    ],
  })

  const remoteConfig = deps.getRemoteServer(webContentsId)

  let initialWorkspaceClient: WsRpcClient
  if (remoteConfig && typeof remoteConfig.url === 'string') {
    // Workspace is remote: connect straight to the remote server
    initialWorkspaceClient = makeClient(remoteConfig.url, {
      token: remoteConfig.token,
      workspaceId: remoteConfig.remoteWorkspaceId,
      webContentsId,
      autoReconnect: true,
      mode: 'remote',
      clientCapabilities: [...LOCAL_CLIENT_CAPABILITIES],
      tlsRejectUnauthorized: false,
    })
    registerRemoteBrowserInvoke(initialWorkspaceClient, remoteConfig.url, remoteConfig.remoteWorkspaceId, deps.capabilities)
    initialWorkspaceClient.connect()
  } else {
    // Workspace is local: the workspace client IS the local client
    initialWorkspaceClient = localClient
  }

  const routedClient = new RoutedClient(localClient, initialWorkspaceClient)
  if (remoteConfig) {
    routedClient.setWorkspaceMapping(workspaceId, remoteConfig.remoteWorkspaceId)
  }

  // Factory for the remote workspace clients that workspace switches create
  routedClient.setClientFactory((remoteServer: RemoteServerConfig) => {
    const remoteClient = makeClient(remoteServer.url, {
      token: remoteServer.token,
      workspaceId: remoteServer.remoteWorkspaceId,
      webContentsId,
      autoReconnect: true,
      mode: 'remote',
      clientCapabilities: [...LOCAL_CLIENT_CAPABILITIES],
      tlsRejectUnauthorized: false,
    })
    registerRemoteBrowserInvoke(remoteClient, remoteServer.url, remoteServer.remoteWorkspaceId, deps.capabilities)
    return remoteClient
  })

  registerRemoteBrowserAuthorization(localClient, routedClient, webContentsId, deps.capabilities)
  // Registered on the routed client so a workspace swap carries them to the new client
  registerBaseCapabilities(routedClient, webContentsId, deps.capabilities)

  localClient.connect()

  return {
    client: routedClient,
    isClientOnly: false,
    onAvailabilityMayChange: (callback) => {
      // The workspace client's state comes through the routed client; LOCAL_ONLY channels
      // depend on the local client, which a remote workspace's state does not cover.
      const offRouted = routedClient.onConnectionStateChanged(() => callback())
      const offLocal = localClient.onConnectionStateChanged(() => callback())
      return () => { offRouted(); offLocal() }
    },
    destroy: () => routedClient.destroy(),
  }
}
