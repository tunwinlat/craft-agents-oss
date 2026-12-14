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

export interface UntrustedLinkRequest {
  action: string
  id?: string
}

/** What the action does, in words the user can judge. Unknown actions fall back to their name. */
function useActionLabel(action: string): string {
  const { t } = useTranslation()
  switch (action) {
    case 'new-session': return t('deepLink.action.newSession')
    case 'rename-session': return t('deepLink.action.renameSession')
    case 'delete-session': return t('deepLink.action.deleteSession')
    case 'flag-session': return t('deepLink.action.flagSession')
    case 'unflag-session': return t('deepLink.action.unflagSession')
    case 'oauth': return t('deepLink.action.oauth')
    case 'delete-source': return t('deepLink.action.deleteSource')
    case 'copy': return t('deepLink.action.copy')
    default: return t('deepLink.action.other', { action })
  }
}

/**
 * Asks before running an action from a link that came from outside the app (see
 * lib/deep-link-trust.ts). Cancel is the default: Escape, the overlay and the Cancel button all
 * refuse, and Cancel takes focus first.
 */
export function UntrustedLinkDialog({
  request,
  onDecide,
}: {
  request: UntrustedLinkRequest | null
  onDecide: (allowed: boolean) => void
}) {
  const { t } = useTranslation()
  const actionLabel = useActionLabel(request?.action ?? '')

  return (
    <Dialog open={request !== null} onOpenChange={(open) => { if (!open) onDecide(false) }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t('deepLink.untrusted.title')}</DialogTitle>
          <DialogDescription>{t('deepLink.untrusted.description')}</DialogDescription>
        </DialogHeader>
        <div className="text-sm">
          <div className="font-medium">{actionLabel}</div>
          {request?.id && (
            <div className="mt-1 text-secondary break-all">{t('deepLink.untrusted.target', { id: request.id })}</div>
          )}
        </div>
        <DialogFooter>
          <Button variant="secondary" autoFocus onClick={() => onDecide(false)}>
            {t('deepLink.untrusted.cancel')}
          </Button>
          <Button variant="danger-solid" onClick={() => onDecide(true)}>
            {t('deepLink.untrusted.confirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
