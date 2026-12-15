/**
 * Settings → App → Sharing (#71): opt-in switches for session sharing and
 * Pages publishing. Both are off by default, including after an upgrade (the
 * setting is new). Turning one on first shows the consent dialog (destination
 * host, who runs it, what is uploaded); turning one off takes effect at once.
 * Links shared earlier stay up until the user stops sharing them, which always
 * works.
 *
 * The status comes from the workspace server, which also enforces it.
 */

import { useCallback, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { SettingsCard, SettingsSection, SettingsToggle } from '@/components/settings'
import {
  describeSharingRefusal,
  ensureSharingConsent,
  setSharingStatusSnapshot,
  useSharingStatus,
} from '@/hooks/useSharingStatus'
import type { ShareKindStatus } from '@craft-agent/shared/sharing/policy'

export function SharingSettingsSection() {
  const { t } = useTranslation()
  const { status } = useSharingStatus()
  const [busy, setBusy] = useState(false)

  const onToggle = useCallback(async (kindStatus: ShareKindStatus, next: boolean) => {
    setBusy(true)
    try {
      if (next) {
        await ensureSharingConsent(kindStatus.kind, 'settings')
      } else {
        setSharingStatusSnapshot(await window.electronAPI.setSharingEnabled(kindStatus.kind, false))
      }
    } catch (error) {
      toast.error(t('toast.unknownError'), {
        description: describeSharingRefusal(t, error instanceof Error ? error.message : String(error), kindStatus.host),
      })
    } finally {
      setBusy(false)
    }
  }, [t])

  const description = (kindStatus: ShareKindStatus): string => {
    const host = kindStatus.host ?? ''
    if (kindStatus.kind === 'session') {
      return kindStatus.isUpstream
        ? t('settings.sharing.sessionsDesc', { host })
        : t('settings.sharing.sessionsDescCustom', { host })
    }
    return kindStatus.isUpstream
      ? t('settings.sharing.pagesDesc', { host })
      : t('settings.sharing.pagesDescCustom', { host })
  }

  const note = (kindStatus: ShareKindStatus): string | undefined => {
    if (!kindStatus.available) return t('settings.sharing.turnedOffForInstall')
    if (kindStatus.reason === 'consent-required') return t('sharing.error.consentRequired', { host: kindStatus.host ?? '' })
    return undefined
  }

  const row = (kindStatus: ShareKindStatus, label: string) => (
    <SettingsToggle
      key={kindStatus.kind}
      label={label}
      description={kindStatus.available ? description(kindStatus) : undefined}
      note={note(kindStatus)}
      checked={kindStatus.enabled}
      disabled={busy || !kindStatus.available}
      onCheckedChange={next => void onToggle(kindStatus, next)}
    />
  )

  return (
    <SettingsSection title={t('settings.sharing.title')}>
      <SettingsCard>
        {status ? (
          <>
            {row(status.session, t('settings.sharing.sessions'))}
            {row(status.pages, t('settings.sharing.pages'))}
          </>
        ) : (
          <SettingsToggle
            label={t('settings.sharing.sessions')}
            description={t('common.loading')}
            checked={false}
            disabled
            onCheckedChange={() => {}}
          />
        )}
      </SettingsCard>
      <p className="mt-2 px-1 text-label-sm text-tertiary">{t('settings.sharing.existingLinks')}</p>
    </SettingsSection>
  )
}
