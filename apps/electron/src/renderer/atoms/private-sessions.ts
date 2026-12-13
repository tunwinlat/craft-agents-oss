import { atom } from 'jotai'

/**
 * Private sessions: which workspaces' Private lists are unlocked in this window. In memory only,
 * so a reload locks everything again; leaving the Private list locks it too (see AppShell).
 *
 * The server keeps its own unlock state per connection (#14) and is the authority: this atom only
 * decides what the UI offers. AppShell tells the server whenever a workspace leaves this set
 * (`lockPrivateSessions`), and a `PRIVATE_LOCKED` error from the server removes the workspace from
 * it (see `isPrivateLockedError`).
 */
export const privateUnlockedWorkspacesAtom = atom<ReadonlySet<string>>(new Set<string>())

/** The PIN prompt: open with the workspace to unlock and what to do once it is unlocked. */
export interface PrivatePinPrompt {
  workspaceId: string
  onUnlocked?: () => void
}

export const privatePinPromptAtom = atom<PrivatePinPrompt | null>(null)

/** Workspaces with Private sessions turned on (kept current by AppShell from workspace settings). */
export const privateEnabledWorkspacesAtom = atom<ReadonlySet<string>>(new Set<string>())

/** True when Private is unlocked in this window for the workspace. */
export function isPrivateUnlockedFor(unlocked: ReadonlySet<string>, workspaceId: string | null | undefined): boolean {
  return !!workspaceId && unlocked.has(workspaceId)
}

/** The set without the given workspaces (the same set when none of them were in it). */
export function withoutWorkspaces(unlocked: ReadonlySet<string>, workspaceIds: Iterable<string | null | undefined>): ReadonlySet<string> {
  let next: Set<string> | null = null
  for (const id of workspaceIds) {
    if (!id || !unlocked.has(id)) continue
    next ??= new Set(unlocked)
    next.delete(id)
  }
  return next ?? unlocked
}

/** Workspaces that were unlocked in `previous` and are not any more in `next`. */
export function relockedWorkspaces(previous: ReadonlySet<string>, next: ReadonlySet<string>): string[] {
  return [...previous].filter(id => !next.has(id))
}

/**
 * The server refused because this connection has not unlocked Private (or the unlock expired).
 * Branches on `.code`; in the desktop app the contextBridge drops custom error properties, so it
 * falls back to the `PRIVATE_LOCKED` token the server puts in the message.
 */
export function isPrivateLockedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return typeof error === 'string' && /\bPRIVATE_LOCKED\b/.test(error)
  if ((error as { code?: unknown }).code === 'PRIVATE_LOCKED') return true
  const message = (error as { message?: unknown }).message
  return typeof message === 'string' && /\bPRIVATE_LOCKED\b/.test(message)
}

/** Session fields the server withholds from a locked connection, and the client drops on relock. */
export interface PrivateSessionContent {
  isPrivate?: boolean
  name?: string
  preview?: string
}

/**
 * A private session as a locked connection sees it: the server marks it `privateLocked` and leaves
 * out its name and preview. (`privateLocked` lands in the shared session DTO with #14; read it
 * loosely until then.)
 */
export function isRedactedPrivateSession(session: PrivateSessionContent): boolean {
  return (session as { privateLocked?: unknown }).privateLocked === true
}

/**
 * Merge a session from the server over the one already in memory. A redacted copy (sent while
 * this connection was locked, e.g. a refresh that was already in flight when the PIN was entered)
 * never replaces a name or preview the window already has; a real copy always wins. Nothing is
 * kept once Private is locked again, because relocking drops them (see `redactPrivateSession`).
 */
export function mergePrivateSessionContent<T extends PrivateSessionContent>(incoming: T, existing: PrivateSessionContent | null | undefined): T {
  if (!existing || !isRedactedPrivateSession(incoming)) return incoming
  if (existing.name === undefined && existing.preview === undefined) return incoming
  return {
    ...incoming,
    name: incoming.name ?? existing.name,
    preview: incoming.preview ?? existing.preview,
  }
}

/** The session without what only an unlocked window may hold. */
export function redactPrivateSession<T extends PrivateSessionContent>(session: T): T {
  if (session.isPrivate !== true) return session
  const { name: _name, preview: _preview, ...rest } = session
  return { ...rest, privateLocked: true } as unknown as T
}
