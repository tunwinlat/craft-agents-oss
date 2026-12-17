/**
 * Which primary list a session belongs to, shared by the sidebar counts, the session list,
 * navigation (next/first session) and search so they always agree.
 *
 * - Private sessions appear only in the Private list (PIN-guarded), never anywhere else. Private
 *   wins over a project binding.
 * - Project sessions (a `projectId`, not private) live in their project space only. They are in
 *   none of the main lists (All Sessions, statuses, Flagged, Labels, Views, Archived, Automation
 *   runs). An automation run bound to a project belongs to the project, not to Automation runs.
 * - Sessions created by automations live in "Automation runs" instead of All Sessions and its
 *   status items; they still show under Flagged, Labels and Views, which the user chose
 *   explicitly, and under Archived once archived.
 *
 * Separation is presentational only: the session stays reachable by id, search RPCs and tools.
 */

import { isProjectScoped } from '@craft-agent/shared/projects/visibility'

export interface BucketedSession {
  isArchived?: boolean
  isPrivate?: boolean
  triggeredBy?: unknown
  projectId?: string | null
}

export type PrimaryFilterKind =
  | 'allSessions' | 'flagged' | 'archived' | 'state' | 'label' | 'view' | 'automationRuns' | 'private' | 'project'

export const isPrivateSession = (s: BucketedSession): boolean => s.isPrivate === true

export const isAutomationRun = (s: BucketedSession): boolean => !!s.triggeredBy

/**
 * The base membership of a primary filter, before its own criteria (status id, label, view).
 * `'project'` is the membership of *any* project space (archived included, so a space can offer
 * an archived view); callers narrow to one project with `projectId`.
 */
export function inPrimaryFilter(s: BucketedSession, kind: PrimaryFilterKind): boolean {
  if (kind === 'private') return isPrivateSession(s)
  if (isPrivateSession(s)) return false
  if (kind === 'project') return isProjectScoped(s)
  if (isProjectScoped(s)) return false
  const archived = s.isArchived === true
  switch (kind) {
    case 'archived':
      return archived
    case 'automationRuns':
      return !archived && isAutomationRun(s)
    case 'allSessions':
    case 'state':
      return !archived && !isAutomationRun(s)
    default:
      // flagged, label, view
      return !archived
  }
}
