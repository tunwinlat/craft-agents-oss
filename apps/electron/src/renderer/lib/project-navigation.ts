/**
 * Pure navigation rules for project spaces (docs/design/project-orchestration.md §4):
 * every session id still opens, and opening one selects the space it lives in.
 * No React, no window: unit-tested in __tests__/project-navigation.test.ts.
 */
import type { NavigationState } from '../../shared/types'
import type { SessionMeta } from '@/atoms/sessions'
import { findOrchestrator, isOrchestrationProject, projectOfSession } from '@/utils/project-space'

type ProjectRef = {
  id: string
  slug: string
  mode?: 'standard' | 'orchestration'
  orchestratorSessionId?: string
}

/**
 * Where an open session belongs. A project-scoped session opened from any list (deep link,
 * notification, "open session" link, restored URL) moves to its project space; one open inside a
 * project space it is not part of (moved out, or private) moves back to All Sessions. Returns
 * `null` when the state is already right, or when it can't be decided yet (the project list is
 * still loading, so a session of an unknown project stays where it is).
 */
export function projectSpaceRedirect(
  state: NavigationState,
  metaById: ReadonlyMap<string, SessionMeta>,
  projects: readonly ProjectRef[],
): NavigationState | null {
  if (state.navigator !== 'sessions' || !state.details) return null
  const filter = state.filter
  if (filter.kind === 'private' || state.viewMode === 'board') return null
  const meta = metaById.get(state.details.sessionId)
  if (!meta) return null
  const home = projectOfSession(meta, projects)
  if (home) {
    if (filter.kind === 'project' && filter.projectSlug === home.slug) return null
    return { ...state, filter: { kind: 'project', projectSlug: home.slug } }
  }
  if (filter.kind !== 'project') return null
  // Inside a project space with a session that isn't part of any known project
  if (meta.projectId && !meta.isPrivate && !projects.some(p => p.id === meta.projectId)) return null
  return { ...state, filter: { kind: 'allSessions' } }
}

/**
 * What a project space selects when it is opened without a session: in an orchestration project
 * always the orchestrator chat (no list to choose from), in a standard project nothing special
 * (the caller falls back to the last/first session as for any list).
 */
export function projectSpaceAutoSelection(
  slug: string,
  metaById: ReadonlyMap<string, SessionMeta>,
  projects: readonly ProjectRef[],
): { kind: 'orchestrator'; sessionId: string } | { kind: 'none-yet' } | { kind: 'standard' } {
  const project = projects.find(p => p.slug === slug)
  if (!project) return { kind: 'standard' }
  if (!isOrchestrationProject(project)) return { kind: 'standard' }
  const orchestrator = findOrchestrator(project, metaById)
  return orchestrator ? { kind: 'orchestrator', sessionId: orchestrator.id } : { kind: 'none-yet' }
}
