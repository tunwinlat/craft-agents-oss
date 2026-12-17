/**
 * useProjectState: the project's STATE.md ledger for the orchestrator command centre.
 *
 * Reads through the read-only `projects:getState` RPC (`electronAPI.getProjectState`). There is no
 * change event: it reads on mount and again whenever `refreshKey` changes (the orchestrator
 * finishing a turn, see `useTurnCounter`). A missing method (older server or preload) is
 * `unavailable`, so the ledger line renders nothing; the rest of the space is unaffected.
 *
 * Stale replies are dropped, and a refresh keeps the previous text on screen instead of flashing
 * a skeleton.
 */
import { useEffect, useRef, useState } from 'react'
import { readLedger, type LedgerState, type ProjectStateApi } from '@/components/projects/orchestrator-console'

export function useProjectState(
  workspaceId: string | null | undefined,
  projectSlug: string,
  refreshKey: unknown = 0,
  /** Test seam; defaults to the preload API */
  api: ProjectStateApi | undefined = typeof window === 'undefined' ? undefined : (window.electronAPI as unknown as ProjectStateApi | undefined),
): LedgerState {
  const [state, setState] = useState<LedgerState>({ status: 'loading' })

  useEffect(() => {
    if (!workspaceId) return
    // A reply that arrives after a newer read started (or after unmount) is dropped
    let stale = false
    void readLedger(api, workspaceId, projectSlug).then(next => {
      if (!stale) setState(next)
    })
    return () => { stale = true }
  }, [workspaceId, projectSlug, refreshKey, api])

  return state
}

/**
 * Counts turns finishing: increments each time `busy` goes from true to false. Used as the
 * ledger's refresh key, because the orchestrator rewrites STATE.md during its turns.
 */
export function useTurnCounter(busy: boolean | undefined): number {
  const [count, setCount] = useState(0)
  const was = useRef(!!busy)
  useEffect(() => {
    if (was.current && !busy) setCount(c => c + 1)
    was.current = !!busy
  }, [busy])
  return count
}
