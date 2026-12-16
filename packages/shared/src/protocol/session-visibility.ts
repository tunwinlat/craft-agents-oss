/** The persisted visibility flag is shared by RPC and callers without a PIN context. */
export function isPrivateSession(session: { isPrivate?: boolean }): boolean {
  return session.isPrivate === true
}
