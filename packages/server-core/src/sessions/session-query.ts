/**
 * Session queries for agent tools (`list_sessions`, `get_session_info`).
 *
 * Pure functions over plain session metadata, so the visibility rules can be tested without a
 * SessionManager. See docs/design/project-orchestration.md §4.
 *
 * Project separation is presentational, not an access boundary: project sessions stay readable.
 * Private sessions keep their own rules and win over project scoping.
 */

import { isProjectScoped } from '@craft-agent/shared/projects'

/** The session fields the queries read (structurally satisfied by the renderer-side `Session`). */
export interface QuerySession {
  id: string
  name?: string
  labels?: string[]
  sessionStatus?: string
  createdAt?: number
  projectId?: string | null
  parentSessionId?: string
  taskSlug?: string
  isPrivate?: boolean
  team?: { teamSlug: string; profileId: string }
  delegation?: { kind: 'member' | 'team' | 'handover' | 'worker'; status: 'running' | 'delivered' | 'failed' | 'stopped'; updatedAt: number }
}

export interface QueryCaller {
  id: string
  isPrivate?: boolean
  projectId?: string | null
}

export interface QueryProject {
  id: string
  slug: string
}

export interface ListQueryOptions {
  status?: string
  label?: string
  search?: string
  sortBy?: 'recent' | 'name' | 'status'
  limit?: number
  offset?: number
  /** A project id or slug, or `"*"` for every project (and non-project sessions). */
  project?: string
  /** Only the direct children of this session. */
  parentSessionId?: string
}

export const LIST_SESSIONS_DEFAULT_LIMIT = 20
export const LIST_SESSIONS_MAX_LIMIT = 100

/** Entry like `priority::3` → `priority`. Injected so this module stays independent of the labels package. */
export type LabelIdExtractor = (entry: string) => string

export interface ListedSession {
  id: string
  name: string
  labels: string[]
  status: string
  createdAt: number
  projectId?: string
  projectSlug?: string
  parentSessionId?: string
  taskSlug?: string
  team?: { teamSlug: string; profileId: string }
  delegation?: { kind: string; status: string; updatedAt: number }
}

export interface ListedSessions {
  total: number
  returned: number
  sessions: ListedSession[]
  /** Set when the default scope hid project sessions from a caller outside any project. */
  projectSessionsHidden?: number
  /** How to see the hidden project sessions (only with `projectSessionsHidden > 0`). */
  hint?: string
}

/**
 * Resolve a `project` argument. `"*"` means "no project restriction" and returns `'*'`;
 * an unknown project throws with the known slugs, so the agent can correct itself.
 */
export function resolveProjectArg(arg: string, projects: readonly QueryProject[]): string {
  const value = arg.trim()
  if (value === '*') return '*'
  const match = projects.find(p => p.id === value) ?? projects.find(p => p.slug === value)
  if (!match) {
    const known = projects.slice(0, 20).map(p => p.slug).join(', ')
    throw new Error(`Project not found: "${arg}".${known ? ` Known projects: ${known}.` : ' This workspace has no projects.'}`)
  }
  return match.id
}

export function listSessionsForCaller(
  all: readonly QuerySession[],
  caller: QueryCaller,
  projects: readonly QueryProject[],
  options: ListQueryOptions | undefined,
  labelId: LabelIdExtractor,
): ListedSessions {
  const limit = Math.max(1, Math.min(options?.limit ?? LIST_SESSIONS_DEFAULT_LIMIT, LIST_SESSIONS_MAX_LIMIT))
  const offset = Math.max(0, options?.offset ?? 0)

  // Private sessions stay out of the agent's listing (only the session itself is exempt)
  let sessions = all.filter(s => !s.isPrivate || s.id === caller.id)

  if (options?.status) sessions = sessions.filter(s => s.sessionStatus === options.status)
  if (options?.label) {
    const wanted = options.label
    // By label id: valued entries (`priority::3`) carry the id before the separator
    sessions = sessions.filter(s => s.labels?.some(entry => entry === wanted || labelId(entry) === wanted))
  }
  if (options?.search) {
    const needle = options.search.toLowerCase()
    sessions = sessions.filter(s => s.name?.toLowerCase().includes(needle))
  }
  if (options?.parentSessionId) {
    sessions = sessions.filter(s => s.parentSessionId === options.parentSessionId)
  }

  // Project scope. Explicit `project` wins. Asking for the children of one session is already
  // explicit, so it does not get a project default either. Otherwise: inside a project → its own
  // project, outside → the main list's view (no project sessions).
  let hidden: number | undefined
  if (options?.project !== undefined && options.project.trim() !== '') {
    const target = resolveProjectArg(options.project, projects)
    if (target !== '*') sessions = sessions.filter(s => s.projectId === target)
  } else if (!options?.parentSessionId) {
    if (caller.projectId) {
      const own = caller.projectId
      sessions = sessions.filter(s => s.projectId === own)
    } else {
      const before = sessions.length
      sessions = sessions.filter(s => !isProjectScoped(s))
      hidden = before - sessions.length
    }
  }

  const sortBy = options?.sortBy ?? 'recent'
  sessions = [...sessions]
  if (sortBy === 'recent') sessions.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
  else if (sortBy === 'name') sessions.sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''))
  else if (sortBy === 'status') sessions.sort((a, b) => (a.sessionStatus ?? '').localeCompare(b.sessionStatus ?? ''))

  const slugById = new Map(projects.map(p => [p.id, p.slug]))
  const page = sessions.slice(offset, offset + limit)
  const result: ListedSessions = {
    total: sessions.length,
    returned: page.length,
    sessions: page.map(s => ({
      id: s.id,
      name: s.name ?? s.id,
      labels: s.labels ?? [],
      status: s.sessionStatus ?? 'todo',
      createdAt: s.createdAt ?? 0,
      projectId: s.projectId ?? undefined,
      ...(s.projectId && slugById.has(s.projectId) ? { projectSlug: slugById.get(s.projectId) } : {}),
      parentSessionId: s.parentSessionId,
      taskSlug: s.taskSlug,
      ...(s.team ? { team: { teamSlug: s.team.teamSlug, profileId: s.team.profileId } } : {}),
      ...(s.delegation ? { delegation: { kind: s.delegation.kind, status: s.delegation.status, updatedAt: s.delegation.updatedAt } } : {}),
    })),
  }
  if (hidden !== undefined) {
    result.projectSessionsHidden = hidden
    if (hidden > 0) {
      result.hint = `${hidden} session${hidden === 1 ? ' lives' : 's live'} inside projects and ${hidden === 1 ? 'is' : 'are'} not listed. Pass project: "<slug>" to list one project's sessions, or project: "*" for everything.`
    }
  }
  return result
}

/** The project/team/delegation fields get_session_info adds. */
export function sessionInfoExtras(
  session: Pick<QuerySession, 'projectId' | 'team' | 'delegation'>,
  projects: readonly QueryProject[],
): { projectSlug?: string; team?: { teamSlug: string; profileId: string }; delegation?: { kind: string; status: string; updatedAt: number } } {
  const slug = session.projectId ? projects.find(p => p.id === session.projectId)?.slug : undefined
  return {
    ...(slug ? { projectSlug: slug } : {}),
    ...(session.team ? { team: { teamSlug: session.team.teamSlug, profileId: session.team.profileId } } : {}),
    ...(session.delegation ? { delegation: { kind: session.delegation.kind, status: session.delegation.status, updatedAt: session.delegation.updatedAt } } : {}),
  }
}
