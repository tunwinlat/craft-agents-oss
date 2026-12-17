/**
 * Project visibility rules, shared by the renderer (list membership) and the
 * server (agent session tools). See docs/design/project-orchestration.md §4.
 *
 * Project separation is presentational, not an access boundary: project
 * sessions leave the main session list but stay readable by RPC, events,
 * search and session tools. Private sessions keep their own rules and win.
 */

export interface ProjectScopedSessionLike {
  projectId?: string | null;
  isPrivate?: boolean;
}

/**
 * True when a session lives inside a project space and therefore must not
 * appear in the main (non-project) session list. Private sessions return
 * false: they stay in the Private list regardless of project binding.
 */
export function isProjectScoped(session: ProjectScopedSessionLike): boolean {
  return !!session.projectId && !session.isPrivate;
}
