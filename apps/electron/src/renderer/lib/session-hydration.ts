/**
 * Hydration of sessions the renderer hears about before it has them (#54).
 *
 * The server emits `session_created` (id only) and then, for a delegated team member,
 * `session_metadata_changed { team, delegation }`. The renderer used to build a blank session from
 * the metadata event, which showed as a top-level "New chat" row if the `session_created` fetch
 * had not landed yet, or never did. This controller makes an event for an unknown session id fetch
 * the session first (one fetch per id, shared with `session_created`), so no placeholder is built.
 *
 * - Events that only set state (name, labels, status, flags, team/delegation) are kept and replayed in
 *   order once the session is loaded, so the final state is the latest one even if the fetched copy
 *   was generated before a later event.
 * - Other events (streaming, `complete`, `error`, ...) are dropped: the fetched copy is current, and
 *   replaying them on top of it could apply a message twice.
 * - If the fetch fails or finds nothing, the caller's `recover` refreshes the session list instead.
 */

/** Event types that set state and are safe to apply again on top of a freshly fetched session. */
const REPLAYABLE_WHEN_UNKNOWN = new Set([
  'session_metadata_changed',
  'session_status_changed',
  'session_flagged',
  'session_unflagged',
  'name_changed',
  'labels_changed',
  'title_generated',
])

export function isReplayableWhenUnknown(eventType: string): boolean {
  return REPLAYABLE_WHEN_UNKNOWN.has(eventType)
}

export interface SessionHydrationDeps<TSession, TEvent extends { type: string }> {
  /** Fetch the session from the server. Null when the server has no such session. */
  fetchSession: (sessionId: string) => Promise<TSession | null>
  /** Put a fetched session into the store (add it, or replace a metadata-only copy). */
  applySession: (session: TSession) => void
  /** Repair the list from the server after a failed or empty fetch. Must not remove sessions. */
  recover: (sessionId: string, error: unknown) => void | Promise<void>
  /** Apply an event that was held back while the session was being fetched. */
  replay: (event: TEvent) => void
}

export interface SessionHydrationController<TEvent extends { type: string }> {
  /**
   * Start (or join) the fetch for a session id. Resolves when the session is loaded, or the failure
   * has been handed to `recover`. `session_created` calls this directly.
   */
  hydrate: (sessionId: string) => Promise<void>
  /**
   * Hold an event for a session that is not in the store: start the fetch if none is running and
   * replay the event after it if it only sets state. Returns void; the event is never processed
   * against a blank session.
   */
  deferUnknown: (sessionId: string, event: TEvent) => void
  /** True while a fetch for the id is in flight. */
  isHydrating: (sessionId: string) => boolean
}

export function createSessionHydrationController<TSession, TEvent extends { type: string }>(
  deps: SessionHydrationDeps<TSession, TEvent>,
): SessionHydrationController<TEvent> {
  const inFlight = new Map<string, Promise<void>>()
  const held = new Map<string, TEvent[]>()

  const hydrate = (sessionId: string): Promise<void> => {
    const running = inFlight.get(sessionId)
    if (running) return running

    const run = (async () => {
      let loaded = false
      try {
        const session = await deps.fetchSession(sessionId)
        if (session) {
          deps.applySession(session)
          loaded = true
        } else {
          await deps.recover(sessionId, null)
        }
      } catch (error) {
        try {
          await deps.recover(sessionId, error)
        } catch (recoverError) {
          console.error('[session-hydration] Recovery after a failed session fetch also failed:', recoverError)
        }
      } finally {
        inFlight.delete(sessionId)
        const events = held.get(sessionId) ?? []
        held.delete(sessionId)
        if (loaded) {
          for (const event of events) deps.replay(event)
        }
      }
    })()

    inFlight.set(sessionId, run)
    return run
  }

  return {
    hydrate,
    deferUnknown(sessionId, event) {
      if (isReplayableWhenUnknown(event.type)) {
        const events = held.get(sessionId)
        if (events) events.push(event)
        else held.set(sessionId, [event])
      }
      void hydrate(sessionId)
    },
    isHydrating: (sessionId) => inFlight.has(sessionId),
  }
}
