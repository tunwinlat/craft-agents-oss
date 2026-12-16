import { createHash } from 'node:crypto'

export const AUTHORIZE_REMOTE_BROWSER = 'client:browser:authorize'
export const CONFIRM_REMOTE_BROWSER_AUTHORIZATION = '__browser:confirm-authorization'

/** Prevent identical workspace/session IDs on different servers from sharing a pane. */
export function remoteBrowserScope(url: string, workspaceId: string): string {
  return createHash('sha256').update(JSON.stringify([new URL(url).href, workspaceId])).digest('hex')
}
