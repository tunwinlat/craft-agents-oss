/**
 * Pure helpers for navigating the Private list (#28): which route a session opens on from the
 * current list, what to do when the Private list is shown while locked, and which empty state a
 * session list shows. Kept free of React so they can be unit tested.
 */

import { buildRouteFromNavigationState } from '../../shared/route-parser'
import type { ViewRoute } from '../../shared/routes'
import type { SessionFilter } from '../../shared/types'

/**
 * The route that shows `sessionId` inside the list described by `filter` (All Sessions when there
 * is none). Used for "open in new panel" so a session opened from the Private list stays in a
 * Private route and doesn't lock Private by leaving it.
 */
export function sessionRouteForFilter(filter: SessionFilter | null | undefined, sessionId: string): ViewRoute {
  return buildRouteFromNavigationState({
    navigator: 'sessions',
    filter: filter ?? { kind: 'allSessions' },
    details: { type: 'session', sessionId },
  }) as ViewRoute
}

/**
 * Whether Private sessions are on for the active workspace: `undefined` until the active
 * workspace's settings have loaded. A value loaded for another workspace (the one before a switch)
 * doesn't count, so nothing acts on it while the new workspace's settings are in flight.
 */
export interface LoadedPrivateEnabled {
  workspaceId: string
  enabled: boolean
}

export function privateEnabledFor(
  loaded: LoadedPrivateEnabled | null | undefined,
  activeWorkspaceId: string | null | undefined,
): boolean | undefined {
  if (!loaded || !activeWorkspaceId || loaded.workspaceId !== activeWorkspaceId) return undefined
  return loaded.enabled
}

/** What to do when the focused panel shows the Private list. */
export type PrivateArrivalAction = 'none' | 'prompt' | 'redirect'

export interface PrivateArrivalState {
  filterKind: SessionFilter['kind'] | undefined
  workspaceId: string | null | undefined
  unlocked: boolean
  /** `undefined` while the workspace settings are loading */
  privateEnabled: boolean | undefined
  promptOpen: boolean
  promptDismissed: boolean
}

/**
 * Arriving at the Private list while locked (reload, link, back button): ask for the PIN when
 * Private is on, leave for All Sessions when it is off, and wait while it isn't known yet (a
 * reload would otherwise always bounce to All Sessions before the settings load).
 */
export function privateArrivalAction(state: PrivateArrivalState): PrivateArrivalAction {
  if (state.filterKind !== 'private' || !state.workspaceId) return 'none'
  if (state.unlocked || state.promptOpen || state.promptDismissed) return 'none'
  if (state.privateEnabled === undefined) return 'none'
  return state.privateEnabled ? 'prompt' : 'redirect'
}

/**
 * Private locks again when the last panel showing the Private list leaves it (navigates away or
 * closes), not whenever the focused panel is something else.
 */
export function shouldRelockPrivate(previouslyShown: boolean, nowShown: boolean): boolean {
  return previouslyShown && !nowShown
}

/** Which empty state a session list shows when it has nothing to show. */
export type SessionListEmptyState = 'archived' | 'automationRuns' | 'private' | 'privateLocked' | 'default'

export function sessionListEmptyState(
  filter: SessionFilter | null | undefined,
  options: { privateUnlocked: boolean },
): SessionListEmptyState {
  switch (filter?.kind) {
    case 'archived':
      return 'archived'
    case 'automationRuns':
      return 'automationRuns'
    case 'private':
      return options.privateUnlocked ? 'private' : 'privateLocked'
    default:
      return 'default'
  }
}

/**
 * Params for the empty state's "New session" button: a session started from the Private list is
 * private (and opens in the Private list); one started from a status or label list gets that
 * status or label.
 */
export function emptyStateNewSessionParams(
  filter: SessionFilter | null | undefined,
  /** Id of the project behind a `project` filter */
  projectId?: string,
): { status?: string; label?: string; private?: boolean; project?: string } | undefined {
  if (filter?.kind === 'private') return { private: true }
  if (filter?.kind === 'project') return projectId ? { project: projectId } : undefined
  if (filter?.kind === 'state') return { status: filter.stateId }
  if (filter?.kind === 'label') return { label: filter.labelId }
  return undefined
}
