/**
 * Typed access to the team workers RPCs (`ElectronAPI.listTeamWorkers` and friends).
 * Returns undefined where the host doesn't provide them (an older server).
 */
import type { ElectronAPI } from '../../../shared/types'

export type WorkersApi = Pick<ElectronAPI, 'listTeamWorkers' | 'saveTeamWorker' | 'deleteTeamWorker' | 'pruneTeamWorkers'>

/** The workers RPCs, or undefined where the host doesn't provide them (older server). */
export function workersApi(): WorkersApi | undefined {
  const api = (typeof window !== 'undefined' ? window.electronAPI : undefined) as Partial<WorkersApi> | undefined
  if (!api || typeof api.listTeamWorkers !== 'function') return undefined
  return api as WorkersApi
}
