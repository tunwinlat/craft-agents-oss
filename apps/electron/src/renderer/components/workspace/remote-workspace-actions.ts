/**
 * Renderer-side wrapper for creating a workspace on a remote server.
 *
 * The renderer never picks a channel or calls an arbitrary server: it asks the main process for the one
 * typed operation (`createRemoteWorkspace`), and main validates the URL and talks to the fixed
 * create-workspace channel. Kept out of the component so the call shape is testable.
 */
import type { ElectronAPI } from '../../../shared/types'

export type RemoteWorkspaceApi = Pick<ElectronAPI, 'createRemoteWorkspace'>

export async function createWorkspaceOnRemoteServer(
  api: RemoteWorkspaceApi,
  serverUrl: string,
  token: string,
  name: string,
): Promise<{ id: string; name: string }> {
  return api.createRemoteWorkspace({ url: serverUrl, token, name })
}
