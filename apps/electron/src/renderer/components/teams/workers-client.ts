/**
 * Typed access to the team workers RPCs.
 *
 * TEMPORARY SHIM: the four methods are added to `ElectronAPI` (apps/electron/src/shared/types.ts)
 * and the channel map by the server branch. Until that lands, this local type lets the renderer
 * compile. At integration, delete the `WorkersApi` interface and return `window.electronAPI`
 * directly from `workersApi()`.
 */
import type { TeamWorkersInfo, TeamWorkerUserUpdate } from '@craft-agent/shared/teams/types'

export interface WorkersApi {
  listTeamWorkers(workspaceId: string, teamSlug: string): Promise<TeamWorkersInfo>
  saveTeamWorker(
    workspaceId: string, teamSlug: string, memberId: string, workerId: string, update: TeamWorkerUserUpdate, revision: string,
  ): Promise<{ success: boolean; error?: string; revision?: string }>
  deleteTeamWorker(workspaceId: string, teamSlug: string, memberId: string, workerId: string): Promise<{ success: boolean; error?: string }>
  pruneTeamWorkers(
    workspaceId: string, teamSlug: string, items: Array<{ memberId: string; workerId: string }>, opts: { delete: boolean },
  ): Promise<{ success: boolean; archived: number; deleted: number; error?: string }>
}

/** The workers RPCs, or undefined where the host doesn't provide them (older server). */
export function workersApi(): WorkersApi | undefined {
  const api = (typeof window !== 'undefined' ? window.electronAPI : undefined) as unknown as Partial<WorkersApi> | undefined
  if (!api || typeof api.listTeamWorkers !== 'function') return undefined
  return api as WorkersApi
}
