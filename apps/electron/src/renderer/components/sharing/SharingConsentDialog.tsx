/**
 * Consent dialog for session sharing and Pages publishing (#71).
 *
 * Shown when a switch is turned on in Settings → App → Sharing, or when Share
 * or Publish is used while that kind is off or its destination host changed.
 * It names the host, says who runs it and what gets uploaded. Confirming sends
 * that host to the server, which records it and refuses uploads to any other
 * host until the user confirms again.
 *
 * Accessibility: Radix Dialog traps focus, closes on Escape and labels the
 * dialog from DialogTitle / DialogDescription. Cancel gets initial focus.
 * DialogFooter stacks the buttons on narrow screens.
 */

import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { ShieldAlert } from 'lucide-react'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Spinner } from '@craft-agent/ui'
import type { ShareKind } from '@craft-agent/shared/sharing/policy'
import { sharingConsentCopy } from './consent-copy'
import {
  cancelSharingConsent,
  confirmSharingConsent,
  describeSharingRefusal,
  useSharingConsentRequest,
  type SharingConsentIntent,
} from '@/hooks/useSharingStatus'

export interface SharingConsentDialogProps {
  kind: ShareKind
  host: string
  isUpstream: boolean
  /** The user agreed to a different host before; this asks for the new one */
  hostChanged: boolean
  intent: SharingConsentIntent
  open: boolean
  busy?: boolean
  error?: string | null
  onConfirm: () => void
  onCancel: () => void
  /** Element to focus after the dialog closes (it has no DialogTrigger for Radix to restore to) */
  returnFocus?: HTMLElement | null
}

export function SharingConsentDialog({
  kind,
  host,
  isUpstream,
  hostChanged,
  intent,
  open,
  busy,
  error,
  onConfirm,
  onCancel,
  returnFocus,
}: SharingConsentDialogProps) {
  const { t } = useTranslation()
  const cancelRef = React.useRef<HTMLButtonElement>(null)
  const copy = sharingConsentCopy(t, { kind, host, isUpstream, hostChanged, intent })

  return (
    <Dialog open={open} onOpenChange={next => { if (!next && !busy) onCancel() }}>
      <DialogContent
        className="sm:max-w-lg"
        data-testid="sharing-consent-dialog"
        onOpenAutoFocus={event => {
          event.preventDefault()
          cancelRef.current?.focus()
        }}
        onCloseAutoFocus={event => {
          event.preventDefault()
          if (returnFocus?.isConnected) returnFocus.focus()
        }}
      >
        <DialogHeader>
          <DialogTitle>{copy.title}</DialogTitle>
          <DialogDescription>{copy.description}</DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-3 text-label text-secondary">
          {copy.details && <p>{copy.details}</p>}
          {copy.upstreamNote && (
            <p className="flex items-start gap-2 rounded-lg border border-[color:var(--info-border)] bg-info-tint p-3 text-foreground">
              <ShieldAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              <span>{copy.upstreamNote}</span>
            </p>
          )}
          <p className="text-label-sm text-tertiary">{copy.rememberNote}</p>
          {error && <p role="alert" className="text-label-sm text-destructive">{error}</p>}
        </div>

        <DialogFooter>
          <Button ref={cancelRef} variant="ghost" onClick={onCancel} disabled={busy}>
            {t('common.cancel')}
          </Button>
          <Button variant="primary" onClick={onConfirm} disabled={busy}>
            {busy && <Spinner className="text-label-sm" />}
            {copy.confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/**
 * Renders the dialog for the pending `ensureSharingConsent` request. Mounted
 * once next to the Toaster (desktop and Web UI), so menus that close before
 * the user answers don't take the dialog with them.
 */
export function SharingConsentHost() {
  const { t } = useTranslation()
  const request = useSharingConsentRequest()
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)

  React.useEffect(() => {
    setBusy(false)
    setError(null)
  }, [request])

  // The host unmounts the dialog when the request settles, which may skip
  // Radix's close handling: give focus back here too if nothing holds it
  const lastRequest = React.useRef<typeof request>(null)
  React.useEffect(() => {
    const previous = lastRequest.current
    lastRequest.current = request
    if (!request && previous?.returnFocus?.isConnected) {
      const active = document.activeElement
      if (!active || active === document.body) previous.returnFocus.focus()
    }
  }, [request])

  if (!request) return null
  const { status, intent } = request

  return (
    <SharingConsentDialog
      kind={status.kind}
      host={status.host}
      isUpstream={status.isUpstream}
      hostChanged={status.reason === 'consent-required'}
      intent={intent}
      open
      busy={busy}
      error={error}
      returnFocus={request.returnFocus}
      onCancel={() => cancelSharingConsent(request)}
      onConfirm={async () => {
        setBusy(true)
        setError(null)
        try {
          await confirmSharingConsent(request)
        } catch (err) {
          setError(describeSharingRefusal(t, err instanceof Error ? err.message : String(err), status.host))
          setBusy(false)
        }
      }}
    />
  )
}
