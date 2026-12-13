/**
 * Pure helpers for navigating the Private list (#28): which route a session opens on from the
 * current list, what to do when the Private list is shown while locked, and when it locks again.
 * Kept free of React so they can be unit tested.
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
