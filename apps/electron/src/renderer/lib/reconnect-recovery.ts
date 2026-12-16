import type { SessionMeta } from '@/atoms/sessions'

export function getSessionsToRefreshAfterStaleReconnect(
  metaMap: Map<string, SessionMeta>,
  activeSessionId: string | null
): string[] {
  const refreshIds = new Set<string>()

  if (activeSessionId) {
    refreshIds.add(activeSessionId)
  }

  for (const [sessionId, meta] of metaMap) {
    if (meta.isProcessing) {
      refreshIds.add(sessionId)
    }
  }

  return [...refreshIds]
}

export type SessionRefreshResult = 'refreshed' | 'preserved_stale_messages' | 'private_locked' | 'failed'

/**
 * Refresh one session after a stale reconnect, retrying while the server may still be restarting
 * the session subprocess or lazy-loading its messages. `private_locked` is final: a stale
 * reconnect hands the window a new connection id, so the server has no unlock for it, and asking
 * again (or forcing a reload) can only be refused again until the PIN is entered (#101).
 */
export async function refreshSessionWithRetry(
  refresh: () => Promise<SessionRefreshResult>,
  options: {
    delaysMs?: readonly number[]
    sleep?: (ms: number) => Promise<void>
    onRetry?: (delayMs: number, previous: SessionRefreshResult) => void
  } = {},
): Promise<SessionRefreshResult> {
  const delays = options.delaysMs ?? [2000, 4000]
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)))
  let result = await refresh()
  for (const delay of delays) {
    if (result === 'refreshed' || result === 'private_locked') break
    options.onRetry?.(delay, result)
    await sleep(delay)
    result = await refresh()
  }
  return result
}
