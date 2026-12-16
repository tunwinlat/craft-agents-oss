/**
 * Client capabilities served from main.
 *
 * The server asks its client to do things only a desktop can: open a URL or file, show a
 * dialog, drive a browser pane. They used to run in the preload, which called back into main
 * for the privileged parts. They now run here directly, against the window that owns the
 * connection. Behaviour is unchanged, apart from the URL guard noted on CLIENT_OPEN_EXTERNAL.
 */

import {
  CLIENT_OPEN_EXTERNAL,
  CLIENT_OPEN_PATH,
  CLIENT_SHOW_IN_FOLDER,
  CLIENT_CONFIRM_DIALOG,
  CLIENT_OPEN_FILE_DIALOG,
  CLIENT_BROWSER_INVOKE,
  type BrowserCapabilityRequest,
  type ConfirmDialogSpec,
  type FileDialogSpec,
  type RpcClient,
} from '@craft-agent/server-core/transport'
import { classifyExternalUrl, formatBlockedUrlError } from '@craft-agent/shared/utils/url-safety'
import { parseRemoteBrowserOwner, RPC_CHANNELS } from '@craft-agent/shared/protocol'
import { AUTHORIZE_REMOTE_BROWSER, remoteBrowserScope } from '../../shared/remote-browser'
import type { RoutedClient } from '../../transport/routed-client'
import type { WsRpcClient } from '../../transport/client'

/** What the capabilities need from the app. Real implementations are wired in `index.ts`. */
export interface CapabilityDeps {
  openExternal(url: string): Promise<void>
  openPath(path: string): Promise<string>
  showItemInFolder(path: string): void
  showMessageBox(webContentsId: number, spec: ConfirmDialogSpec): Promise<{ response: number }>
  showOpenDialog(webContentsId: number, spec: FileDialogSpec): Promise<{ canceled: boolean; filePaths: string[] }>
  dispatchBrowserCapability(req: BrowserCapabilityRequest, scope: string): Promise<unknown>
  confirmRemoteBrowserAuthorization(webContentsId: number, nonce: string, ownerIds: string[]): void
  warn(message: string, ...context: unknown[]): void
}

function requireString(value: unknown, what: string): string {
  if (typeof value !== 'string' || value === '') throw new Error(`Invalid ${what}`)
  return value
}

function requireObject<T extends object>(value: unknown, what: string): T {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Invalid ${what}`)
  return value as T
}

/** Capabilities every client advertises, wherever it is connected. */
export function registerBaseCapabilities(
  client: Pick<RpcClient, 'handleCapability'>,
  webContentsId: number,
  deps: CapabilityDeps,
): void {
  client.handleCapability(CLIENT_OPEN_EXTERNAL, async (url: unknown) => {
    const target = requireString(url, 'URL')
    // A remote server can ask for this, so refuse the schemes OPEN_URL refuses (javascript:,
    // data:, file: ...). Everything else goes to the OS as before.
    const classification = classifyExternalUrl(target)
    if (classification.kind === 'dangerous') {
      deps.warn(`[capability] Blocked ${CLIENT_OPEN_EXTERNAL}: ${formatBlockedUrlError(classification)}`)
      throw new Error(formatBlockedUrlError(classification))
    }
    await deps.openExternal(target)
  })

  client.handleCapability(CLIENT_OPEN_PATH, async (path: unknown) => {
    const error = await deps.openPath(requireString(path, 'path'))
    return { error: error || undefined }
  })

  client.handleCapability(CLIENT_SHOW_IN_FOLDER, (path: unknown) => {
    deps.showItemInFolder(requireString(path, 'path'))
  })

  client.handleCapability(CLIENT_CONFIRM_DIALOG, async (spec: unknown) => {
    return await deps.showMessageBox(webContentsId, requireObject<ConfirmDialogSpec>(spec, 'dialog spec'))
  })

  client.handleCapability(CLIENT_OPEN_FILE_DIALOG, async (spec: unknown) => {
    return await deps.showOpenDialog(webContentsId, requireObject<FileDialogSpec>(spec, 'dialog spec'))
  })
}

/**
 * Let a remote server drive this machine's browser panes. The scope is derived here from the
 * server URL and the request's workspace, never taken from a renderer.
 */
export function registerRemoteBrowserInvoke(
  wsClient: Pick<WsRpcClient, 'handleCapability'>,
  url: string,
  workspaceId: string | undefined,
  deps: CapabilityDeps,
): void {
  wsClient.handleCapability(CLIENT_BROWSER_INVOKE, (req: BrowserCapabilityRequest) => {
    if (!req?.workspaceId || (workspaceId && workspaceId !== req.workspaceId)) return
    return deps.dispatchBrowserCapability(req, remoteBrowserScope(url, req.workspaceId))
  })
}

/**
 * The local server asks which of its remote browser owners this window's remote workspace
 * confirms; the answer is delivered to main directly under this window's id.
 */
export function registerRemoteBrowserAuthorization(
  localClient: Pick<WsRpcClient, 'handleCapability'>,
  routedClient: RoutedClient,
  webContentsId: number,
  deps: CapabilityDeps,
): void {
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
    deps.confirmRemoteBrowserAuthorization(webContentsId, nonce, authorized)
  })
}
