/**
 * Import an exported resource bundle into the target workspace of "Send to workspace".
 *
 * Remote targets go through `importResourceToWorkspace(targetWorkspaceId, …)`: the main process looks up
 * the saved remote URL and token by workspace id, so the renderer never reads or passes them for this call.
 * Local targets use the regular RPC.
 */
import type { ElectronAPI, ResourceBundle, ResourceImportMode, ResourceImportResult, Workspace } from '../../../shared/types'

export type ResourceImportApi = Pick<ElectronAPI, 'importResources' | 'importResourceToWorkspace'>

export function importResourceIntoTarget(
  api: ResourceImportApi,
  target: Pick<Workspace, 'id' | 'remoteServer'>,
  bundle: ResourceBundle,
  mode: ResourceImportMode,
): Promise<ResourceImportResult> {
  if (target.remoteServer) {
    return api.importResourceToWorkspace(target.id, bundle, mode)
  }
  return api.importResources(target.id, bundle, mode)
}
