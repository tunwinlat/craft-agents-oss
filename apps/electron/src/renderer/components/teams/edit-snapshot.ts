/**
 * Edit snapshots for the team and profile editors (#25).
 *
 * An editor diffs its draft against the value it had when the dialog opened, not against the live
 * prop: `teams:changed` updates the prop while the dialog is open (an agent, the add-member popup or
 * another window rewrote the team), and diffing against it would make every field changed on disk
 * look like the user's edit, so Save would write the stale value back. Saving the diff against the
 * snapshot writes only what the user changed and keeps the rest of the on-disk change.
 *
 * Pure state + a small hook; the transitions are unit-tested in __tests__/edit-snapshot.test.ts.
 */
import * as React from 'react'

export interface EditSnapshot<D> {
  /** The value when the dialog opened (or was reloaded): what Save diffs against */
  original: D
  /** The user's working copy */
  draft: D
  /** Live value the user chose to keep editing over ("Keep editing"); hides the banner for it */
  dismissed?: D
}

/** Snapshot `live` and start a draft from it (dialog opened, or "Reload"). */
export function startEdit<D>(live: D): EditSnapshot<D> {
  return { original: live, draft: live }
}

/**
 * Whether the value on disk changed since the snapshot, and the user hasn't already chosen to keep
 * editing over this version of it.
 */
export function isChangedOnDisk<D>(state: EditSnapshot<D>, live: D, same: (a: D, b: D) => boolean): boolean {
  if (same(live, state.original)) return false
  return !(state.dismissed !== undefined && same(live, state.dismissed))
}

/** "Keep editing": hide the banner for this on-disk version; Save still writes only the user's fields. */
export function keepEditing<D>(state: EditSnapshot<D>, live: D): EditSnapshot<D> {
  return { ...state, dismissed: live }
}

/** Field-wise equality of flat drafts whose values are strings or string lists. */
export function sameFields<D extends object>(a: D, b: D): boolean {
  if (a === b) return true
  const keys = Object.keys(a) as Array<keyof D>
  if (keys.length !== Object.keys(b).length) return false
  return keys.every(key => {
    const x = a[key] as unknown, y = b[key] as unknown
    if (Array.isArray(x) && Array.isArray(y)) return x.length === y.length && x.every((v, i) => v === y[i])
    return x === y
  })
}

export interface EditSnapshotApi<D> {
  original: D
  draft: D
  setDraft: (update: (prev: D) => D) => void
  /** The live value differs from the snapshot (and the user hasn't dismissed this version) */
  changedOnDisk: boolean
  /** Re-snapshot the live value and reset the draft to it */
  reload: () => void
  /** Dismiss the changed-on-disk notice for the current live value */
  keepEditing: () => void
}

/** Editor state plus whether the dialog was open when it was last synced. */
export interface EditSession<D> extends EditSnapshot<D> {
  open: boolean
}

/**
 * One render's sync of the editor with its props: a fresh snapshot of `live` when the dialog opens;
 * otherwise the same session object (in particular, a new `live` while open leaves the snapshot alone).
 */
export function syncEditSession<D>(session: EditSession<D>, open: boolean, live: D): EditSession<D> {
  if (open === session.open) return session
  return open ? { ...startEdit(live), open } : { ...session, open }
}

/**
 * Snapshot `live` each time `open` turns true; the snapshot then stays fixed while the dialog is open.
 * The reset happens during render (not in an effect), so the first open frame already shows the
 * fresh draft instead of the previous one.
 */
export function useEditSnapshot<D>(open: boolean, live: D, same: (a: D, b: D) => boolean): EditSnapshotApi<D> {
  const [session, setSession] = React.useState<EditSession<D>>(() => ({ ...startEdit(live), open }))
  const current = syncEditSession(session, open, live)
  if (current !== session) setSession(current)

  const liveRef = React.useRef(live)
  liveRef.current = live
  const setDraft = React.useCallback((update: (prev: D) => D) => {
    setSession(prev => ({ ...prev, draft: update(prev.draft) }))
  }, [])
  const reload = React.useCallback(() => setSession(prev => ({ ...startEdit(liveRef.current), open: prev.open })), [])
  const dismiss = React.useCallback(() => setSession(prev => ({ ...keepEditing(prev, liveRef.current), open: prev.open })), [])

  return {
    original: current.original,
    draft: current.draft,
    setDraft,
    changedOnDisk: open && isChangedOnDisk(current, live, same),
    reload,
    keepEditing: dismiss,
  }
}
