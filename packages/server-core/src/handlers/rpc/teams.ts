import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import { getWorkspaceByNameOrId } from '@craft-agent/shared/config'
import type { AgentTeam, AgentTeamUpdate, TeamProfileUpdate, TeamSetupInfo } from '@craft-agent/shared/teams'
import type { RpcServer } from '@craft-agent/server-core/transport'
import type { HandlerDeps } from '../handler-deps'

export const HANDLED_CHANNELS = [
  RPC_CHANNELS.teams.LIST,
  RPC_CHANNELS.teams.SETUP_INFO,
  RPC_CHANNELS.teams.SAVE_TEAM,
  RPC_CHANNELS.teams.DELETE_TEAM,
  RPC_CHANNELS.teams.ADD_PROFILE,
  RPC_CHANNELS.teams.SAVE_PROFILE,
  RPC_CHANNELS.teams.DELETE_PROFILE,
] as const

type MutationResult = { success: boolean; error?: string }

export function registerTeamsHandlers(
  server: RpcServer,
  deps: HandlerDeps,
  /** Workspace lookup (tests pass their own instead of reading the config). */
  resolveWorkspace: (workspaceId: string) => { id: string; rootPath: string } | null = getWorkspaceByNameOrId,
): void {
  const log = deps.platform.logger

  /** Push the fresh team list to every client of the workspace (payload: workspaceId, teams). */
  async function pushTeamsChanged(workspaceId: string, rootPath: string): Promise<void> {
    try {
      const { loadTeams } = await import('@craft-agent/shared/teams')
      const teams: AgentTeam[] = loadTeams(rootPath)
      // teams.CHANGED isn't in BroadcastEventMap yet, so use the untyped push.
      server.push(RPC_CHANNELS.teams.CHANGED, { to: 'workspace', workspaceId }, workspaceId, teams)
    } catch (error) {
      log?.error(`TEAMS_CHANGED: failed to broadcast for ${workspaceId}: ${(error as Error).message}`)
    }
  }

  /** Run a mutation; expected failures come back as { success: false, error }. */
  async function mutate(
    tag: string,
    workspaceId: string,
    fn: (rootPath: string, teams: typeof import('@craft-agent/shared/teams')) => void,
  ): Promise<MutationResult> {
    const workspace = resolveWorkspace(workspaceId)
    if (!workspace) return { success: false, error: `Workspace not found: ${workspaceId}` }
    const teams = await import('@craft-agent/shared/teams')
    try {
      fn(workspace.rootPath, teams)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      log?.warn(`${tag}: ${message}`)
      return { success: false, error: message }
    }
    await pushTeamsChanged(workspace.id, workspace.rootPath)
    return { success: true }
  }

  server.handle(RPC_CHANNELS.teams.LIST, async (_ctx, workspaceId: string): Promise<AgentTeam[]> => {
    const workspace = resolveWorkspace(workspaceId)
    if (!workspace) {
      log?.error(`TEAMS_LIST: Workspace not found: ${workspaceId}`)
      return []
    }
    const { loadTeams } = await import('@craft-agent/shared/teams')
    return loadTeams(workspace.rootPath)
  })

  server.handle(RPC_CHANNELS.teams.SETUP_INFO, async (_ctx, workspaceId: string): Promise<TeamSetupInfo> => {
    const workspace = resolveWorkspace(workspaceId)
    if (!workspace) {
      log?.error(`TEAMS_SETUP_INFO: Workspace not found: ${workspaceId}`)
      return { connections: [], sources: [], skills: [] }
    }
    const { getTeamSetupInfo } = await import('@craft-agent/shared/teams')
    return getTeamSetupInfo(workspace.rootPath)
  })

  server.handle(RPC_CHANNELS.teams.SAVE_TEAM, async (_ctx, workspaceId: string, teamSlug: string, update: AgentTeamUpdate) =>
    mutate('TEAMS_SAVE_TEAM', workspaceId, (root, t) => t.saveTeam(root, teamSlug, update ?? {})))

  server.handle(RPC_CHANNELS.teams.DELETE_TEAM, async (_ctx, workspaceId: string, teamSlug: string) => {
    const result = await mutate('TEAMS_DELETE_TEAM', workspaceId, (root, t) => t.deleteTeam(root, teamSlug))
    // Its sessions still working would otherwise run on, and report, for a team that is gone (#23)
    if (result.success) {
      const workspace = resolveWorkspace(workspaceId)
      if (workspace) deps.sessionManager.stopTeamSessions(workspace.id, teamSlug)
    }
    return result
  })

  server.handle(
    RPC_CHANNELS.teams.ADD_PROFILE,
    async (
      _ctx,
      workspaceId: string,
      teamSlug: string,
      profile: TeamProfileUpdate & { id?: string; name: string; role: string },
    ): Promise<{ success: boolean; profileId?: string; error?: string }> => {
      let profileId: string | undefined
      const result = await mutate('TEAMS_ADD_PROFILE', workspaceId, (root, t) => {
        if (!profile || typeof profile !== 'object') throw new t.TeamStorageError('Profile is required')
        profileId = t.addProfile(root, teamSlug, profile)
      })
      return result.success ? { success: true, profileId } : result
    },
  )

  server.handle(RPC_CHANNELS.teams.SAVE_PROFILE, async (_ctx, workspaceId: string, teamSlug: string, profileId: string, update: TeamProfileUpdate) =>
    mutate('TEAMS_SAVE_PROFILE', workspaceId, (root, t) => t.saveProfile(root, teamSlug, profileId, update ?? {})))

  server.handle(RPC_CHANNELS.teams.DELETE_PROFILE, async (_ctx, workspaceId: string, teamSlug: string, profileId: string) =>
    mutate('TEAMS_DELETE_PROFILE', workspaceId, (root, t) => t.deleteProfile(root, teamSlug, profileId)))
}
