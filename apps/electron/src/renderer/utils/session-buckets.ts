/**
 * Which primary list a session belongs to, shared by the sidebar counts, the session list,
 * navigation (next/first session) and search so they always agree.
 *
 * - Private sessions appear only in the Private list (PIN-guarded), never anywhere else.
 * - Sessions created by automations live in "Automation runs" instead of All Sessions and its
 *   status items; they still show under Flagged, Labels and Views, which the user chose
 *   explicitly, and under Archived once archived.
 */

export interface BucketedSession {
  isArchived?: boolean
  isPrivate?: boolean
  triggeredBy?: unknown
}

export type PrimaryFilterKind =
  | 'allSessions' | 'flagged' | 'archived' | 'state' | 'label' | 'view' | 'automationRuns' | 'private'

export const isPrivateSession = (s: BucketedSession): boolean => s.isPrivate === true

export const isAutomationRun = (s: BucketedSession): boolean => !!s.triggeredBy

/** The base membership of a primary filter, before its own criteria (status id, label, view). */
export function inPrimaryFilter(s: BucketedSession, kind: PrimaryFilterKind): boolean {
  if (kind === 'private') return isPrivateSession(s)
  if (isPrivateSession(s)) return false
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
