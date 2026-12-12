import { useEffect } from 'react'
import { useAtomValue, useSetAtom } from 'jotai'
import type { AgentTeam } from '@craft-agent/shared/teams/types'
import { teamsByWorkspaceAtom } from '@/atoms/teams'

const EMPTY: AgentTeam[] = []
/** Workspaces whose teams a cached reader already asked for (one request per workspace). */
const requested = new Set<string>()

/**
 * The workspace's teams for many small readers (session-list rows): reads the shared atom and asks
 * for the list once per workspace when nobody loaded it yet, without subscribing each reader to
 * `teams:changed` (the chat header's `useTeams` keeps the atom current).
 */
export function useTeamsCached(workspaceId: string | null | undefined): AgentTeam[] {
  const map = useAtomValue(teamsByWorkspaceAtom)
  const setMap = useSetAtom(teamsByWorkspaceAtom)
  const loaded = !!workspaceId && map.has(workspaceId)

  useEffect(() => {
    if (!workspaceId || loaded || requested.has(workspaceId)) return
    if (typeof window.electronAPI?.listTeams !== 'function') return
    requested.add(workspaceId)
    window.electronAPI.listTeams(workspaceId)
      .then(teams => setMap(prev => (prev.has(workspaceId) ? prev : new Map(prev).set(workspaceId, teams))))
      .catch(() => { requested.delete(workspaceId) })
  }, [workspaceId, loaded, setMap])

  return (workspaceId && map.get(workspaceId)) || EMPTY
}
