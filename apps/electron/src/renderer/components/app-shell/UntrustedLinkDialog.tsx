import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { UntrustedLinkDetails, type UntrustedLinkRequest } from './UntrustedLinkDetails'

export type { UntrustedLinkRequest }

/** How long Allow stays disabled after a request appears, so a click aimed elsewhere can't land on it. */
export const ALLOW_ARM_DELAY_MS = 1000

/**
 * Asks before running an action from a link that came from outside the app (see
 * lib/deep-link-trust.ts). Cancel is the default: Escape, the overlay and the Cancel button all
 * refuse, and Cancel takes focus first. Allow is disabled for a moment whenever a request appears.
 */
export function UntrustedLinkDialog({
  request,
  onDecide,
}: {
  request: UntrustedLinkRequest | null
  onDecide: (allowed: boolean) => void
}) {
  const { t } = useTranslation()
  const [armed, setArmed] = useState(false)

  useEffect(() => {
    setArmed(false)
    if (!request) return
    const timer = setTimeout(() => setArmed(true), ALLOW_ARM_DELAY_MS)
    return () => clearTimeout(timer)
  }, [request])

  return (
    <Dialog open={request !== null} onOpenChange={(open) => { if (!open) onDecide(false) }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t('deepLink.untrusted.title')}</DialogTitle>
          <DialogDescription>{t('deepLink.untrusted.description')}</DialogDescription>
        </DialogHeader>
        {request && <UntrustedLinkDetails request={request} />}
        <DialogFooter>
          <Button variant="secondary" autoFocus onClick={() => onDecide(false)}>
            {t('deepLink.untrusted.cancel')}
          </Button>
          <Button variant="danger-solid" disabled={!armed} onClick={() => { if (armed) onDecide(true) }}>
            {t('deepLink.untrusted.confirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
