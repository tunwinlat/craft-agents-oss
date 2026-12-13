import type { PermissionRequest } from '../../shared/types'

/**
 * The pending prompts without `requestId`. By id, not position: the answer of
 * this window and the `permission_resolved` event for it can arrive in either
 * order, and a session can hold several prompts at once.
 */
export function withoutPermissionRequest(
  pending: Map<string, PermissionRequest[]>,
  sessionId: string,
  requestId: string,
): Map<string, PermissionRequest[]> {
  const queue = pending.get(sessionId)
  if (!queue?.some(request => request.requestId === requestId)) return pending
  const next = new Map(pending)
  const remaining = queue.filter(request => request.requestId !== requestId)
  if (remaining.length === 0) next.delete(sessionId)
  else next.set(sessionId, remaining)
  return next
}

/**
 * The pending prompts with `request` queued for its session; a prompt already held (same
 * `requestId`, e.g. an event replayed after a reconnect) is updated in place, not added twice.
 */
export function withPermissionRequest(
  pending: Map<string, PermissionRequest[]>,
  sessionId: string,
  request: PermissionRequest,
): Map<string, PermissionRequest[]> {
  const next = new Map(pending)
  const queue = pending.get(sessionId) ?? []
  const index = queue.findIndex(held => held.requestId === request.requestId)
  next.set(sessionId, index === -1 ? [...queue, request] : queue.map((held, i) => (i === index ? request : held)))
  return next
}

/**
 * What changed live (events, or this window's own answers) while a snapshot of the pending prompts
 * was being fetched. For these the current state is newer than the snapshot.
 */
export interface PendingPermissionsJournal {
  /** Prompts asked (`permission_request`) or answered (`permission_resolved`, or here) */
  requestIds: Set<string>
  /** Sessions that completed a turn (`complete` drops their prompts) */
  completedSessionIds: Set<string>
}

export function createPendingPermissionsJournal(): PendingPermissionsJournal {
  return { requestIds: new Set(), completedSessionIds: new Set() }
}

/**
 * The pending prompts after a snapshot from the server (`getPendingPermissions`, #23): the snapshot
 * replaces them, so a prompt answered while this client was away (or reloading) goes, and one it never
 * heard of shows. What changed live during the fetch wins over the snapshot (see the journal): a prompt
 * asked meanwhile stays, one answered meanwhile doesn't come back, nor do prompts of a session that
 * completed meanwhile. One entry per `requestId`. The same map comes back when nothing changes.
 *
 * Prompts already held keep their order, and new ones go after them: the dialog shows a session's
 * first prompt, and the server's order (when the prompt was raised) can differ from the order
 * clients were sent them in (when its risk badges were ready). Reordering would swap the prompt on
 * screen under the user's click.
 */
export function applyPendingPermissionsSnapshot(
  current: Map<string, PermissionRequest[]>,
  snapshot: readonly PermissionRequest[],
  journal: PendingPermissionsJournal = createPendingPermissionsJournal(),
): Map<string, PermissionRequest[]> {
  // Still pending per the snapshot, unless changed live during the fetch
  const pending = new Map<string, PermissionRequest>()
  for (const request of snapshot) {
    if (!request?.sessionId || !request.requestId) continue
    if (journal.requestIds.has(request.requestId) || journal.completedSessionIds.has(request.sessionId)) continue
    if (!pending.has(request.requestId)) pending.set(request.requestId, request)
  }

  const next = new Map<string, PermissionRequest[]>()
  const seen = new Set<string>()
  const add = (sessionId: string, request: PermissionRequest) => {
    if (seen.has(request.requestId)) return
    seen.add(request.requestId)
    next.set(sessionId, [...(next.get(sessionId) ?? []), request])
  }

  // Held prompts first, in their order: those still pending (the snapshot's copy), and those
  // that arrived live during the fetch (answered ones are no longer in `current`)
  for (const [sessionId, queue] of current) {
    for (const request of queue) {
      if (journal.requestIds.has(request.requestId)) add(sessionId, request)
      else {
        const fresh = pending.get(request.requestId)
        if (fresh) add(sessionId, fresh)
      }
    }
  }
  // Then the ones this client didn't hold, in the server's order
  for (const request of pending.values()) add(request.sessionId, request)

  return sameRequestIds(current, next) ? current : next
}

function sameRequestIds(a: Map<string, PermissionRequest[]>, b: Map<string, PermissionRequest[]>): boolean {
  if (a.size !== b.size) return false
  for (const [sessionId, queue] of a) {
    const other = b.get(sessionId)
    if (!other || other.length !== queue.length) return false
    if (queue.some((request, i) => request.requestId !== other[i]!.requestId)) return false
  }
  return true
}
