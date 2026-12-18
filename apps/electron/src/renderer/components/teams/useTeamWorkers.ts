import { useCallback, useEffect, useRef, useState } from 'react'
import type { TeamWorkersInfo } from '@craft-agent/shared/teams/types'
import { workersApi } from './workers-client'

export interface TeamWorkersState {
  info: TeamWorkersInfo | null
  loading: boolean
  /** The last load failed (the previous `info`, if any, stays on screen) */
  error: string | null
  /** True when the host has no workers RPCs (older server): the section hides itself */
  unsupported: boolean
  reload: () => void
}

/**
 * The team's workers, stats and per-member tier check. Reloads when `refreshKey` changes (the team
 * object is replaced by every `teams:changed` push, which follows worker file changes). A response
 * that arrives after a newer request was made is dropped (stale-response guard).
 */
export function useTeamWorkers(workspaceId: string, teamSlug: string, refreshKey: unknown): TeamWorkersState {
  const [info, setInfo] = useState<TeamWorkersInfo | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [tick, setTick] = useState(0)
  const seq = useRef(0)
  const unsupported = workersApi() === undefined

  useEffect(() => {
    const api = workersApi()
    if (!api) return
    let cancelled = false
    const mine = ++seq.current
    setLoading(true)
    api.listTeamWorkers(workspaceId, teamSlug)
      .then(result => {
        if (cancelled || mine !== seq.current) return
        // Another team's answer must never show under this team (the user switched teams meanwhile)
        if (result && result.teamSlug !== teamSlug) return
        setInfo(result ?? null)
        setError(null)
      })
      .catch(err => { if (!cancelled && mine === seq.current) setError(err instanceof Error ? err.message : String(err)) })
      .finally(() => { if (!cancelled && mine === seq.current) setLoading(false) })
    return () => { cancelled = true }
  }, [workspaceId, teamSlug, refreshKey, tick])

  // A different team starts from a clean slate
  useEffect(() => { setInfo(null); setError(null) }, [workspaceId, teamSlug])

  const reload = useCallback(() => setTick(n => n + 1), [])
  return { info, loading, error, unsupported, reload }
}
