/**
 * WS-mode preload — replaces the full IPC preload (index.ts).
 *
 * Normal mode (local server):
 *   Creates a RoutedClient that routes LOCAL_ONLY channels to the local
 *   Electron server and REMOTE_ELIGIBLE channels to whichever server owns
 *   the active workspace (local or remote). Workspace switches swap the
 *   workspace client transparently.
 *
 * Thin-client mode (CRAFT_SERVER_URL):
 *   Creates a single WsRpcClient connected to the remote server.
 *   All channels go to the remote server.
 *
 * On localhost the WS handshake completes in <1ms. The React app takes >100ms
 * to initialise, so by the time any component calls an API method, the
 * connection is established.
 */

// Must stay the first import: folds MUSKEG_* env vars into CRAFT_* (e.g. MUSKEG_SERVER_URL).
import '@craft-agent/shared/config/apply-env-aliases'
import '@sentry/electron/preload'
import { contextBridge, ipcRenderer, shell, webUtils } from 'electron'
import { WsRpcClient, type TransportConnectionState } from '../transport/client'
import { RoutedClient } from '../transport/routed-client'
import { buildClientApi } from '../transport/build-api'
import { CHANNEL_MAP } from '../transport/channel-map'
import { createSignInRunner } from '../transport/source-oauth'
import { runLoopbackChatGptOAuth, runLoopbackSourceOAuth, type LoopbackSignInDeps } from '../transport/loopback-sign-in'
import { createCallbackServer } from '@craft-agent/shared/auth/callback-server'
import {
  CLIENT_OPEN_EXTERNAL,
  CLIENT_OPEN_PATH,
  CLIENT_SHOW_IN_FOLDER,
  CLIENT_CONFIRM_DIALOG,
  CLIENT_OPEN_FILE_DIALOG,
  CLIENT_BROWSER_INVOKE,
  LOCAL_CLIENT_CAPABILITIES,
} from '@craft-agent/server-core/transport'
import type { ConfirmDialogSpec, FileDialogSpec, BrowserCapabilityRequest } from '@craft-agent/server-core/transport'
import type { RpcClient } from '@craft-agent/server-core/transport'
import type { RemoteServerConfig } from '@craft-agent/core/types'
import type { ElectronAPI } from '../shared/types'
import type { CraftyApi, CraftyTargetState } from '../shared/crafty'
import { parseRemoteBrowserOwner, RPC_CHANNELS } from '@craft-agent/shared/protocol'
import {
  AUTHORIZE_REMOTE_BROWSER, CONFIRM_REMOTE_BROWSER_AUTHORIZATION, remoteBrowserScope,
} from '../shared/remote-browser'

// ---------------------------------------------------------------------------
// Client interface — common surface for both RoutedClient and WsRpcClient
// ---------------------------------------------------------------------------

interface TransportClient extends RpcClient {
  isChannelAvailable(channel: string): boolean
  getConnectionState(): TransportConnectionState
  onConnectionStateChanged(callback: (state: TransportConnectionState) => void): () => void
  reconnectNow(): void
}

// ---------------------------------------------------------------------------
// Connection setup
// ---------------------------------------------------------------------------

const webContentsId: number = ipcRenderer.sendSync('__get-web-contents-id')
const isClientOnly = !!process.env.CRAFT_SERVER_URL

let client: TransportClient

function registerRemoteBrowserInvoke(wsClient: WsRpcClient, url: string, workspaceId?: string): void {
  wsClient.handleCapability(CLIENT_BROWSER_INVOKE, (req: BrowserCapabilityRequest) => {
    if (!req?.workspaceId || (workspaceId && workspaceId !== req.workspaceId)) return
    return ipcRenderer.invoke('__browser:invoke', req, remoteBrowserScope(url, req.workspaceId))
  })
}

if (isClientOnly) {
  // ── Thin-client mode ───────────────────────────────────────────────────
  // Single WsRpcClient connected directly to the remote server.
  // No local server, no routing — all channels go to remote.

  const wsUrl = process.env.CRAFT_SERVER_URL!
  const wsToken = process.env.CRAFT_SERVER_TOKEN ?? ''

  // Block unencrypted ws:// to non-localhost servers — tokens would be sent in cleartext
  const parsed = new URL(wsUrl)
  const isLocalhost = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '::1'
  if (parsed.protocol === 'ws:' && !isLocalhost) {
    throw new Error(
      `Refusing to connect to remote server over unencrypted ws://. ` +
      `Use wss:// (TLS) for non-localhost connections. ` +
      `Set CRAFT_RPC_TLS_CERT/KEY on the server to enable TLS.`
    )
  }

  // Workspace ID is optional — if missing, renderer shows a workspace picker
  const workspaceId = process.env.CRAFT_WORKSPACE_ID || ipcRenderer.sendSync('__get-workspace-id') || undefined

  const wsClient = new WsRpcClient(wsUrl, {
    token: wsToken,
    workspaceId,
    webContentsId,
    autoReconnect: true,
    mode: 'remote',
    clientCapabilities: [...LOCAL_CLIENT_CAPABILITIES],
  })
  registerRemoteBrowserInvoke(wsClient, wsUrl)
  wsClient.connect()
  client = wsClient

} else {
  // ── Normal mode ────────────────────────────────────────────────────────
  // RoutedClient routes LOCAL_ONLY to local server, REMOTE_ELIGIBLE to
  // whichever server owns the workspace (local or remote).

  const wsPort: number = ipcRenderer.sendSync('__get-ws-port')
  const wsToken: string = ipcRenderer.sendSync('__get-ws-token')
  const workspaceId: string = ipcRenderer.sendSync('__get-workspace-id')

  const localClient = new WsRpcClient(`ws://127.0.0.1:${wsPort}`, {
    token: wsToken,
    workspaceId,
    webContentsId,
    autoReconnect: true,
    mode: 'local',
    clientCapabilities: [
      ...LOCAL_CLIENT_CAPABILITIES.filter(capability => capability !== CLIENT_BROWSER_INVOKE),
      AUTHORIZE_REMOTE_BROWSER,
    ],
  })

  // Check if the current workspace is remote (synchronous IPC during preload eval)
  const remoteConfig: RemoteServerConfig | null = ipcRenderer.sendSync('__get-workspace-remote-config')

  let initialWorkspaceClient: WsRpcClient
  if (remoteConfig && typeof remoteConfig.url === 'string') {
    // Workspace is remote — create a direct connection to the remote server
    initialWorkspaceClient = new WsRpcClient(remoteConfig.url, {
      token: remoteConfig.token,
      workspaceId: remoteConfig.remoteWorkspaceId,
      webContentsId,
      autoReconnect: true,
      mode: 'remote',
      clientCapabilities: [...LOCAL_CLIENT_CAPABILITIES],
      tlsRejectUnauthorized: false,
    })
    registerRemoteBrowserInvoke(initialWorkspaceClient, remoteConfig.url, remoteConfig.remoteWorkspaceId)
    initialWorkspaceClient.connect()
  } else {
    // Workspace is local — workspace client IS the local client
    initialWorkspaceClient = localClient
  }

  const routedClient = new RoutedClient(localClient, initialWorkspaceClient)

  // Set workspace ID mapping if initial workspace is remote
  if (remoteConfig) {
    routedClient.setWorkspaceMapping(workspaceId, remoteConfig.remoteWorkspaceId)
  }

  // Factory for creating remote workspace clients on switch
  routedClient.setClientFactory((remoteServer: RemoteServerConfig) => {
    const remoteClient = new WsRpcClient(remoteServer.url, {
      token: remoteServer.token,
      workspaceId: remoteServer.remoteWorkspaceId,
      webContentsId,
      autoReconnect: true,
      mode: 'remote',
      clientCapabilities: [...LOCAL_CLIENT_CAPABILITIES],
      tlsRejectUnauthorized: false,
    })
    registerRemoteBrowserInvoke(remoteClient, remoteServer.url, remoteServer.remoteWorkspaceId)
    return remoteClient
  })

  localClient.handleCapability(AUTHORIZE_REMOTE_BROWSER, async (nonce: string, ownerIds: string[]) => {
    const remote = routedClient.getRemoteWorkspaceConnection()
    if (!remote || remote.client.getConnectionState().status !== 'connected') return
    const scope = remoteBrowserScope(remote.client.getConnectionState().url, remote.workspaceId)
    const matching = new Map<string, string>()
    for (const id of ownerIds) {
      const owner = parseRemoteBrowserOwner(id)
      if (owner?.scope === scope) matching.set(owner.sessionId, id)
    }
    if (matching.size === 0 || !remote.client.isChannelAvailable(RPC_CHANNELS.sessions.BROWSER_PANE_ACCESS)) return

    const ids = [...matching.keys()]
    const allowed = await Promise.all(Array.from({ length: Math.ceil(ids.length / 256) }, (_, batch) =>
      remote.client.invoke(RPC_CHANNELS.sessions.BROWSER_PANE_ACCESS, ids.slice(batch * 256, (batch + 1) * 256)),
    ))
    if (routedClient.getRemoteWorkspaceConnection()?.client !== remote.client ||
        remote.client.getConnectionState().status !== 'connected') return
    const authorized = allowed.flat().flatMap(id => matching.has(id) ? [matching.get(id)!] : [])
    await ipcRenderer.invoke(CONFIRM_REMOTE_BROWSER_AUTHORIZATION, nonce, authorized)
  })

  localClient.connect()
  client = routedClient
}

// ---------------------------------------------------------------------------
// Register client-side capability handlers (server can invoke these)
// ---------------------------------------------------------------------------

client.handleCapability(CLIENT_OPEN_EXTERNAL, (url: string) => shell.openExternal(url))

client.handleCapability(CLIENT_OPEN_PATH, async (path: string) => {
  const error = await shell.openPath(path)
  return { error: error || undefined }
})

client.handleCapability(CLIENT_SHOW_IN_FOLDER, (path: string) => {
  shell.showItemInFolder(path)
})

client.handleCapability(CLIENT_CONFIRM_DIALOG, async (spec: ConfirmDialogSpec) => {
  return await ipcRenderer.invoke('__dialog:showMessageBox', spec)
})

client.handleCapability(CLIENT_OPEN_FILE_DIALOG, async (spec: FileDialogSpec) => {
  return await ipcRenderer.invoke('__dialog:showOpenDialog', spec)
})

// ---------------------------------------------------------------------------
// Build ElectronAPI proxy
// ---------------------------------------------------------------------------

const api = buildClientApi(client, CHANNEL_MAP, (ch) => client.isChannelAvailable(ch))

;(api as any).getRuntimeEnvironment = (): 'electron' | 'web' => 'electron'

// ---------------------------------------------------------------------------
// Transport connection state logging (for remote connections)
// ---------------------------------------------------------------------------

function formatTransportReason(state: TransportConnectionState): string {
  const err = state.lastError
  if (err) {
    const codePart = err.code ? ` [${err.code}]` : ''
    return `${err.kind}${codePart}: ${err.message}`
  }

  if (state.lastClose?.code != null) {
    const reason = state.lastClose.reason ? ` (${state.lastClose.reason})` : ''
    return `close ${state.lastClose.code}${reason}`
  }

  return 'no additional details'
}

// Log remote connection state changes to main process (visible in terminal + main.log).
// Activates whenever the workspace connection is remote (thin client or remote workspace).
client.onConnectionStateChanged((state) => {
  if (state.mode !== 'remote') return

  const emitToMain = (level: 'info' | 'warn' | 'error', message: string) => {
    ipcRenderer.send('__transport:status', {
      level,
      message,
      status: state.status,
      attempt: state.attempt,
      nextRetryInMs: state.nextRetryInMs,
      error: state.lastError,
      close: state.lastClose,
      url: state.url,
    })
  }

  if (state.status === 'connected') {
    const message = `[transport] connected to ${state.url}`
    console.info(message)
    emitToMain('info', message)
    return
  }

  if (state.status === 'reconnecting') {
    const retry = state.nextRetryInMs != null ? ` retry in ${state.nextRetryInMs}ms` : ''
    const message = `[transport] reconnecting (attempt ${state.attempt})${retry} — ${formatTransportReason(state)}`
    console.warn(message)
    emitToMain('warn', message)
    return
  }

  if (state.status === 'failed' || state.status === 'disconnected') {
    const message = `[transport] ${state.status} — ${formatTransportReason(state)}`
    console.error(message)
    emitToMain('error', message)
  }
})

// ---------------------------------------------------------------------------
// Transport state API (exposed to renderer)
// ---------------------------------------------------------------------------

;(api as any).getTransportConnectionState = async () => client.getConnectionState()
;(api as any).onTransportConnectionStateChanged = (callback: (state: TransportConnectionState) => void) => {
  return client.onConnectionStateChanged(callback)
}
;(api as any).reconnectTransport = async () => {
  client.reconnectNow()
}

// ── performOAuth ─────────────────────────────────────────────────────────
// Loopback sign-in flows live in ../transport/loopback-sign-in.ts (tested there).
const loopbackDeps: LoopbackSignInDeps = {
  invoke: (channel, ...args) => client.invoke(channel, ...args),
  openExternal: (url) => shell.openExternal(url),
  createCallbackServer,
}
;(api as any).performOAuth = createSignInRunner((args, signal) => runLoopbackSourceOAuth(loopbackDeps, args, signal))

// ── startClaudeOAuth ─────────────────────────────────────────────────────
// Override the channel-map stub: the server now returns authUrl without opening
// the browser. We open it locally so it works in remote mode.
// Claude OAuth is two-step: browser opens → user copies code → pastes in UI.
;(api as any).startClaudeOAuth = async (): Promise<{
  success: boolean
  authUrl?: string
  error?: string
}> => {
  try {
    const result = await client.invoke('onboarding:startClaudeOAuth')
    if (result.success && result.authUrl) {
      await shell.openExternal(result.authUrl)
    }
    return result
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : 'Claude OAuth failed',
    }
  }
}

// ── performChatGptOAuth ──────────────────────────────────────────────────
// Overrides the startChatGptOAuth API method so the renderer call is unchanged.
;(api as any).startChatGptOAuth = (connectionSlug: string): Promise<{ success: boolean; error?: string }> =>
  runLoopbackChatGptOAuth(loopbackDeps, connectionSlug)

// App lifecycle — direct IPC (not WS RPC) since it restarts the server itself
;(api as ElectronAPI).relaunchApp = () => ipcRenderer.invoke('app:relaunch')
;(api as ElectronAPI).removeWorkspace = (workspaceId: string) => ipcRenderer.invoke('workspace:remove', workspaceId)
;(api as ElectronAPI).getDefaultZoomLevel = () => ipcRenderer.invoke('zoom:getDefault')
;(api as ElectronAPI).setDefaultZoomLevel = (level: number) => ipcRenderer.invoke('zoom:setDefault', level)
// Crafty (macOS): direct IPC to the main-process controller, never to a remote server.
// The window-only calls are refused by main for any window but the Crafty window.
const crafty: CraftyApi = {
  getStatus: () => ipcRenderer.invoke('crafty:getStatus'),
  setEnabled: (enabled) => ipcRenderer.invoke('crafty:setEnabled', enabled),
  openPermissionSettings: (kind) => ipcRenderer.invoke('crafty:openPermissionSettings', kind),
  requestAccessibility: () => ipcRenderer.invoke('crafty:requestAccessibility'),
  nextEvent: () => ipcRenderer.invoke('crafty:nextEvent'),
  cursor: () => ipcRenderer.invoke('crafty:cursor'),
  setInteractive: (interactive) => ipcRenderer.invoke('crafty:setInteractive', interactive),
  focusPanel: (invocationId) => ipcRenderer.invoke('crafty:focusPanel', invocationId),
  hide: (reason) => ipcRenderer.invoke('crafty:hide', reason),
  setFollow: (strategy) => ipcRenderer.invoke('crafty:setFollow', strategy),
  setTarget: (target) => ipcRenderer.invoke('crafty:setTarget', target),
  onTargetChanged: (callback) => {
    const handler = (_event: unknown, state: CraftyTargetState) => callback(state)
    ipcRenderer.on('crafty:targetChanged', handler)
    return () => { ipcRenderer.removeListener('crafty:targetChanged', handler) }
  },
  createSession: (invocationId, model) => ipcRenderer.invoke('crafty:createSession', invocationId, model),
  listSessions: (invocationId) => ipcRenderer.invoke('crafty:listSessions', invocationId),
  insert: (request) => ipcRenderer.invoke('crafty:insert', request),
  captureRegion: (invocationId) => ipcRenderer.invoke('crafty:captureRegion', invocationId),
  useRecentScreenshot: (invocationId) => ipcRenderer.invoke('crafty:useRecentScreenshot', invocationId),
  openInCraft: (workspaceId, sessionId) => ipcRenderer.invoke('crafty:openInCraft', workspaceId, sessionId),
  openCraft: (invocationId) => ipcRenderer.invoke('crafty:openCraft', invocationId),
  metric: (metric) => ipcRenderer.invoke('crafty:metric', metric),
  setDoubleTap: (value) => ipcRenderer.invoke('crafty:setDoubleTap', value),
  setOpenWith: (value) => ipcRenderer.invoke('crafty:setOpenWith', value),
  warp: (invocationId, point) => ipcRenderer.invoke('crafty:warp', invocationId, point),
  resignKey: (invocationId) => ipcRenderer.invoke('crafty:resignKey', invocationId),
  transform: (request) => ipcRenderer.invoke('crafty:transform', request),
}
;(api as ElectronAPI).crafty = crafty
;(api as ElectronAPI).invokeOnServer = (url: string, token: string, channel: string, ...args: any[]) =>
  ipcRenderer.invoke('server:invokeOnServer', url, token, channel, ...args)
;(api as ElectronAPI).transferSessionToWorkspace = (sessionId: string, targetWorkspaceId: string, sessionIndex?: number, sessionCount?: number) =>
  ipcRenderer.invoke('session:transferToWorkspace', sessionId, targetWorkspaceId, sessionIndex, sessionCount)
;(api as ElectronAPI).onTransferProgress = (cb: (progress: { sessionIndex: number; sessionCount: number; chunkSent: number; chunkTotal: number }) => void) => {
  const handler = (_e: any, progress: { sessionIndex: number; sessionCount: number; chunkSent: number; chunkTotal: number }) => cb(progress)
  ipcRenderer.on('transfer:progress', handler)
  return () => { ipcRenderer.removeListener('transfer:progress', handler) }
}

// System warnings — expose env-based flags set during main process startup
// (preload-only: reads env var directly, no IPC round-trip needed)
;(api as ElectronAPI).getSystemWarnings = async () => ({
  vcredistMissing: process.env.CRAFT_VCREDIST_MISSING === '1',
  downloadUrl: process.env.CRAFT_VCREDIST_URL,
})

// Native window material, passed by the main process as a launch argument (window-manager.ts).
// Read synchronously so the first paint already knows whether the canvas may be translucent.
const WINDOW_VIBRANCY_ARG = '--craft-window-vibrancy='
;(api as ElectronAPI).getWindowVibrancy = () => {
  const value = process.argv.find(arg => arg.startsWith(WINDOW_VIBRANCY_ARG))?.slice(WINDOW_VIBRANCY_ARG.length)
  return value === 'under-window' || value === 'mica' ? value : null
}

// i18n: sync language changes to main process (for native menus/dialogs)
;(api as ElectronAPI).changeLanguage = (lang: string) => ipcRenderer.invoke('i18n:changeLanguage', lang)

// webUtils.getPathForFile: returns the absolute OS path of a File object obtained
// from <input type="file"> or OS drag-drop. Returns null for Files fabricated from
// Blobs (clipboard paste, web-drag) — those are content-only, no filesystem path.
;(api as ElectronAPI).getFilePath = (file: File) => {
  try {
    return webUtils.getPathForFile(file) || null
  } catch {
    return null
  }
}

contextBridge.exposeInMainWorld('electronAPI', api)
