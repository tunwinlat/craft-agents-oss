import { useEffect, useState } from 'react'
import type { TeamSetupInfo } from '@craft-agent/shared/teams/types'

const EMPTY: TeamSetupInfo = { connections: [], sources: [], skills: [] }

/**
 * Connections (+ models), sources and skills a team profile can use. Loaded when `enabled`
 * turns on (e.g. when an editor opens) so the lists are current.
 */
export function useTeamSetupInfo(workspaceId: string | null | undefined, enabled: boolean): {
  info: TeamSetupInfo
  loading: boolean
  /** The lists have arrived (selects bound to them must wait for this, or they reset their value). */
  loaded: boolean
} {
  const [info, setInfo] = useState<TeamSetupInfo>(EMPTY)
  const [loading, setLoading] = useState(false)
  const [loaded, setLoaded] = useState(false)

  useEffect(() => {
    if (!enabled || !workspaceId || typeof window.electronAPI?.getTeamSetupInfo !== 'function') return
    let cancelled = false
    setLoading(true)
    window.electronAPI.getTeamSetupInfo(workspaceId)
      .then(result => { if (!cancelled) { setInfo(result ?? EMPTY); setLoaded(true) } })
      .catch(() => { if (!cancelled) { setInfo(EMPTY); setLoaded(true) } })
      .finally(() => { if (!cancelled) setLoading(false) })
    return () => { cancelled = true }
  }, [workspaceId, enabled])

  return { info, loading, loaded }
}
