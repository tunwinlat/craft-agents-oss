/**
 * Text of the sharing consent dialog (#71), kept apart from the component so
 * it can be tested without rendering a portal.
 */

import type { TFunction } from 'i18next'
import type { ShareKind } from '@craft-agent/shared/sharing/policy'
import type { SharingConsentIntent } from '@/hooks/useSharingStatus'

export interface SharingConsentCopyInput {
  kind: ShareKind
  host: string
  isUpstream: boolean
  /** The user agreed to a different host before; this asks for the new one */
  hostChanged: boolean
  intent: SharingConsentIntent
}

export interface SharingConsentCopy {
  title: string
  /** Main text (wired to aria-describedby); always names the host */
  description: string
  /** What is uploaded, when the description is the host-changed notice */
  details?: string
  /** Who runs the destination; only for the upstream service */
  upstreamNote?: string
  rememberNote: string
  confirmLabel: string
}

/** All text the consent dialog shows, in one place so it can be tested */
export function sharingConsentCopy(
  t: TFunction,
  { kind, host, isUpstream, hostChanged, intent }: SharingConsentCopyInput,
): SharingConsentCopy {
  const isSession = kind === 'session'
  const body = isSession ? t('sharing.consent.sessionBody', { host }) : t('sharing.consent.pagesBody', { host })
  return {
    title: hostChanged
      ? t('sharing.consent.hostChangedTitle')
      : isSession
        ? t('sharing.consent.sessionTitle', { host })
        : t('sharing.consent.pagesTitle', { host }),
    description: hostChanged ? t('sharing.consent.hostChangedBody', { host }) : body,
    details: hostChanged ? body : undefined,
    upstreamNote: isUpstream ? t('sharing.consent.upstreamNote', { host }) : undefined,
    rememberNote: t('sharing.consent.rememberNote'),
    confirmLabel: intent === 'share'
      ? t('sharing.consent.turnOnAndShare')
      : intent === 'publish'
        ? t('sharing.consent.turnOnAndPublish')
        : t('sharing.consent.turnOn'),
  }
}
