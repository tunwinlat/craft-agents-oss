import { useTranslation } from 'react-i18next'
import type { DeepLinkDetails } from '@/lib/deep-link-trust'

export interface UntrustedLinkRequest {
  action: string
  id?: string
  details: DeepLinkDetails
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
 * The action and what it would apply. Every value is rendered as a React text node (never as HTML)
 * and was shortened to one line by planDeepLink().
 */
export function UntrustedLinkDetails({ request }: { request: UntrustedLinkRequest }) {
  const { t } = useTranslation()
  const actionLabel = useActionLabel(request.action)
  const { name, input } = request.details
  return (
    <div className="text-sm">
      <div className="font-medium">{actionLabel}</div>
      {request.id && (
        <div className="mt-1 text-secondary break-all">{t('deepLink.untrusted.target', { id: request.id })}</div>
      )}
      {name && (
        <div className="mt-1 text-secondary break-all">
          {request.action === 'rename-session'
            ? t('deepLink.untrusted.newName', { name })
            : t('deepLink.untrusted.sessionName', { name })}
        </div>
      )}
      {input && (
        <div className="mt-1 text-secondary break-all">{t('deepLink.untrusted.input', { text: input })}</div>
      )}
    </div>
  )
}
