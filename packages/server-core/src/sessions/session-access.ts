/**
 * Who may look at which session through the agent tools.
 */

/**
 * May `caller` look at `target` (get_session_info)? Same workspace only, and a private session only
 * from a private session (the rule `read_session` applies). Callers see "not found" either way.
 */
export function canInspectSession(
  caller: { isPrivate?: boolean; workspaceId: string },
  target: { isPrivate?: boolean; workspaceId: string },
): boolean {
  if (target.workspaceId !== caller.workspaceId) return false
  if (target.isPrivate && !caller.isPrivate) return false
  return true
}
