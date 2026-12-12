import { atom, useAtomValue, useSetAtom } from 'jotai'
import { useEffect } from 'react'
import type { AgentTeam } from '@craft-agent/shared/teams/types'

/** Agent Teams of each workspace (workspaceId → teams), kept current by `useTeams`. */
export const teamsByWorkspaceAtom = atom<ReadonlyMap<string, AgentTeam[]>>(new Map())

/**
 * The workspace's Agent Teams: loads them once and follows `teams:changed` pushes. Safe to call
 * from several components (they share the atom).
 */
export function useTeams(workspaceId: string | null | undefined): AgentTeam[] {
  const map = useAtomValue(teamsByWorkspaceAtom)
  const setMap = useSetAtom(teamsByWorkspaceAtom)

  useEffect(() => {
    if (!workspaceId || typeof window.electronAPI?.listTeams !== 'function') return
    let cancelled = false
    const put = (id: string, teams: AgentTeam[]) => setMap(prev => new Map(prev).set(id, teams))
    window.electronAPI.listTeams(workspaceId).then(teams => { if (!cancelled) put(workspaceId, teams) }).catch(() => {})
    const off = window.electronAPI.onTeamsChanged?.((changedWorkspaceId, teams) => put(changedWorkspaceId, teams))
    return () => { cancelled = true; off?.() }
  }, [workspaceId, setMap])

  return (workspaceId && map.get(workspaceId)) || EMPTY
}

const EMPTY: AgentTeam[] = []
