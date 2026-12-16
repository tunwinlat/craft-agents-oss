/**
 * Session sharing / Pages publishing opt-in (#71), as evaluated by the
 * workspace server.
 *
 * - One module-level status snapshot shared by every menu and dialog. Each
 *   mount refreshes it (concurrent refreshes are merged), so a menu opened
 *   after a change in another window still shows the current state.
 * - `ensureSharingConsent(kind)` is what share/publish actions call first:
 *   when the kind is on for the current host it resolves at once; otherwise
 *   it opens the consent dialog (rendered once by <SharingConsentHost />) and
 *   resolves true only after the user confirmed and the server recorded it.
 *
 * The UI only decides what to offer. The server refuses uploads on its own
 * while sharing is off, so a stale snapshot can never cause an upload.
 */

import * as React from 'react'
import type { TFunction } from 'i18next'
import type { ShareKind, ShareKindStatus, SharingStatus } from '@craft-agent/shared/sharing/policy'

let snapshot: SharingStatus | null = null
let inflight: Promise<SharingStatus | null> | null = null
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** Replace the snapshot (e.g. with the status returned by setSharingEnabled) */
export function setSharingStatusSnapshot(next: SharingStatus | null): void {
  snapshot = next
  emit()
}

export function getSharingStatusSnapshot(): SharingStatus | null {
  return snapshot
}

export function refreshSharingStatus(): Promise<SharingStatus | null> {
  if (inflight) return inflight
  const api = typeof window !== 'undefined' ? window.electronAPI : undefined
  if (!api?.getSharingStatus) return Promise.resolve(snapshot)
  inflight = api.getSharingStatus()
    .then(status => {
      setSharingStatusSnapshot(status)
      return status
    })
    .catch(() => snapshot)
    .finally(() => { inflight = null })
  return inflight
}

export function useSharingStatus(): { status: SharingStatus | null; loaded: boolean } {
  const status = React.useSyncExternalStore(subscribe, () => snapshot, () => snapshot)
  React.useEffect(() => {
    void refreshSharingStatus()
  }, [])
  return { status, loaded: status !== null }
}

/**
 * Open the settings page that holds the sharing switches. Loaded lazily:
 * the navigation module pulls in the whole app, which this store doesn't need.
 */
export function openSharingSettings(): void {
  void import('@/lib/navigate').then(({ navigate, routes }) => navigate(routes.view.settings('app')))
}

// ---------------------------------------------------------------------------
// Consent requests
// ---------------------------------------------------------------------------

/** Where the request came from: Settings ("Turn On") or a share/publish action */
export type SharingConsentIntent = 'settings' | 'share' | 'publish'

export interface SharingConsentRequest {
  status: ShareKindStatus & { host: string }
  intent: SharingConsentIntent
  resolve: (confirmed: boolean) => void
  /** Where focus goes when the dialog closes (the dialog has no DialogTrigger) */
  returnFocus?: HTMLElement | null
}

type FocusDoc = Pick<Document, 'activeElement' | 'body' | 'getElementById'>

/**
 * The element to give focus back to when the consent dialog closes. When the
 * request came from a dropdown item, that item unmounts with the menu, so use
 * the menu's trigger button instead (Radix labels menu content with the
 * trigger's id). Returns null when there is nothing sensible (body, no
 * trigger, e.g. a context menu).
 */
export function resolveFocusReturnTarget(doc: FocusDoc | undefined = typeof document !== 'undefined' ? document : undefined): HTMLElement | null {
  const active = doc?.activeElement as HTMLElement | null | undefined
  if (!doc || !active || active === doc.body) return null
  const menu = active.closest?.('[role="menu"]')
  if (!menu) return active
  const triggerId = menu.getAttribute('aria-labelledby')
  return triggerId ? (doc.getElementById(triggerId) as HTMLElement | null) : null
}

let consentRequest: SharingConsentRequest | null = null
const consentListeners = new Set<() => void>()

function setConsentRequest(next: SharingConsentRequest | null): void {
  consentRequest = next
  for (const listener of consentListeners) listener()
}

/** The consent request waiting for an answer, if any */
export function getPendingSharingConsent(): SharingConsentRequest | null {
  return consentRequest
}

export function useSharingConsentRequest(): SharingConsentRequest | null {
  return React.useSyncExternalStore(
    listener => {
      consentListeners.add(listener)
      return () => { consentListeners.delete(listener) }
    },
    () => consentRequest,
    () => consentRequest,
  )
}

/**
 * Turn the kind on after the user confirms the destination. Called by the
 * consent dialog. Throws when the server refuses (e.g. the host changed again).
 */
export async function confirmSharingConsent(request: SharingConsentRequest): Promise<void> {
  const next = await window.electronAPI.setSharingEnabled(request.status.kind, true, request.status.host)
  setSharingStatusSnapshot(next)
  if (consentRequest === request) setConsentRequest(null)
  request.resolve(next[request.status.kind].enabled)
}

export function cancelSharingConsent(request: SharingConsentRequest): void {
  if (consentRequest === request) setConsentRequest(null)
  request.resolve(false)
}

/**
 * Resolve true when uploads of `kind` may go ahead. Fetches the current
 * status first; when the kind is off (or its host changed) it shows the
 * consent dialog and waits for the user. Resolves false on cancel, or when
 * the kind is unavailable or the status can't be read.
 */
export async function ensureSharingConsent(kind: ShareKind, intent: SharingConsentIntent): Promise<boolean> {
  const status = (await refreshSharingStatus())?.[kind]
  if (!status) return false
  if (status.enabled) return true
  if (!status.available || !status.host) return false
  // A newer request replaces an older one that is still open
  if (consentRequest) cancelSharingConsent(consentRequest)
  return new Promise<boolean>(resolve => {
    setConsentRequest({ status: { ...status, host: status.host! }, intent, resolve, returnFocus: resolveFocusReturnTarget() })
  })
}

// ---------------------------------------------------------------------------
// Refusals from the server
// ---------------------------------------------------------------------------

/** True when an error code or message is a server-side sharing refusal */
export function isSharingRefusalText(codeOrMessage: string | undefined): boolean {
  return !!codeOrMessage && /SHARING_(DISABLED|UNAVAILABLE|CONSENT_REQUIRED|CONSENT_MISMATCH)\b/.test(codeOrMessage)
}

/**
 * Localized text for a refusal. The server sends `SHARING_*` codes (as a
 * ShareResult code or a message prefix); the raw code is never shown.
 */
export function describeSharingRefusal(t: TFunction, codeOrMessage: string | undefined, host: string | null | undefined): string {
  const text = codeOrMessage ?? ''
  if (/SHARING_UNAVAILABLE\b/.test(text)) return t('sharing.error.unavailable')
  if (/SHARING_CONSENT_(REQUIRED|MISMATCH)\b/.test(text)) return t('sharing.error.consentRequired', { host: host ?? '' })
  return t('sharing.error.disabled')
}

/** Test seam: forget the snapshot and any open request */
export function resetSharingStatusForTests(): void {
  snapshot = null
  inflight = null
  consentRequest = null
  emit()
}
