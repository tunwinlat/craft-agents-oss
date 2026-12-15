/**
 * AboutUpdatesRow
 *
 * The "Updates" row in Settings → App → About. Renders the status line,
 * download progress and the single relevant action for the current updater
 * state. The state → UI mapping is in hooks/update-status.ts.
 */

import { useEffect, useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { formatDistanceToNow } from 'date-fns'
import { Button } from '@/components/ui/button'
import { Spinner } from '@craft-agent/ui'
import { getDateLocale } from '@craft-agent/shared/i18n'
import { PROJECT_URL } from '@craft-agent/shared/branding'
import { SettingsRow, SettingsToggle } from '@/components/settings'
import type { useUpdateChecker } from '@/hooks/useUpdateChecker'
import {
  getAutoCheckToggleView,
  getUpdateStatusView,
  type UpdateStatus,
} from '@/hooks/update-status'

const RELEASES_URL = `${PROJECT_URL}/releases`

/** Short, change-only text for the screen-reader live region (no percent or clock churn). */
const ANNOUNCE_KEYS: Partial<Record<UpdateStatus['kind'], string>> = {
  upToDate: 'settings.about.status.upToDate',
}

/** Re-render every `intervalMs` while `active`, so relative times stay fresh. */
function useNow(active: boolean, intervalMs = 60_000): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const id = window.setInterval(() => setNow(Date.now()), intervalMs)
    return () => window.clearInterval(id)
  }, [active, intervalMs])
  return now
}

interface AboutUpdatesRowProps {
  updateChecker: ReturnType<typeof useUpdateChecker>
}

export function AboutUpdatesRow({ updateChecker }: AboutUpdatesRowProps) {
  const { t, i18n } = useTranslation()
  const statusId = useId()
  const { status, checkForUpdates, installUpdate } = updateChecker
  const now = useNow(status.kind === 'upToDate')

  const view = getUpdateStatusView(status, {
    formatRelativeTime: (epochMs) => formatDistanceToNow(Math.min(epochMs, now), {
      addSuffix: true,
      locale: getDateLocale(i18n.language),
    }),
  })

  const message = t(view.messageKey, view.messageParams)
  const announceKey = ANNOUNCE_KEYS[status.kind]
  const announcement = announceKey ? t(announceKey) : message

  const description = (
    <>
      <span id={statusId} className={view.tone === 'error' ? 'text-destructive' : undefined}>
        {message}
      </span>
      {view.showReleasesLink && (
        <>
          {' '}
          <button
            type="button"
            className="underline underline-offset-2 hover:text-foreground focus-visible:text-foreground"
            onClick={() => { void window.electronAPI.openUrl(RELEASES_URL) }}
          >
            {t('settings.about.viewReleases')}
          </button>
        </>
      )}
      {/* Announce state changes only; the visible text above may tick (relative time). */}
      <span role="status" aria-live="polite" className="sr-only">{announcement}</span>
    </>
  )

  return (
    <SettingsRow label={t('settings.about.updates')} description={description}>
      {view.progress !== null && (
        <div className="flex items-center gap-2">
          <div
            role="progressbar"
            aria-label={t('settings.about.downloadProgress')}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={view.progress}
            aria-valuetext={`${view.progress}%`}
            className="h-1.5 w-28 overflow-hidden rounded-full bg-fill-pressed"
          >
            <div
              className="h-full rounded-full bg-current text-accent transition-[width] duration-300 ease-out"
              style={{ width: `${view.progress}%` }}
            />
          </div>
          <span aria-hidden="true" className="w-9 text-right text-label-sm tabular-nums text-tertiary">
            {view.progress}%
          </span>
        </div>
      )}
      {view.action === null && view.busy && <Spinner />}
      {(view.action === 'check' || view.action === 'retry') && (
        <Button
          variant="secondary"
          size="md"
          onClick={() => { void checkForUpdates() }}
          disabled={view.busy}
          aria-describedby={statusId}
        >
          {view.busy ? (
            <>
              <Spinner />
              {t('common.checking')}
            </>
          ) : view.action === 'retry' ? (
            t('common.retry')
          ) : (
            t('settings.about.checkNow')
          )}
        </Button>
      )}
      {view.action === 'install' && (
        <Button
          variant="primary"
          size="md"
          onClick={() => { void installUpdate() }}
          aria-describedby={statusId}
        >
          {t('settings.about.restartToUpdate')}
        </Button>
      )}
    </SettingsRow>
  )
}

/**
 * "Check for updates automatically" (Settings → App → About). On by default. Off skips the
 * launch and periodic checks; Check Now still works. The MUSKEG_DISABLE_UPDATES env var wins:
 * the switch is then shown off and disabled with a note naming the variable, and the Updates
 * row above shows no Check Now (the updater never loads).
 */
export function AboutAutoCheckToggle({ updateChecker }: AboutUpdatesRowProps) {
  const { t } = useTranslation()
  const isWeb = window.electronAPI.getRuntimeEnvironment() === 'web'
  const view = getAutoCheckToggleView(updateChecker.updateInfo, { isWeb })
  if (!view.visible) return null
  return (
    <SettingsToggle
      label={t('settings.about.autoCheck')}
      description={
        view.lockedByEnv
          ? t('settings.about.autoCheckEnvNote', { name: view.envName })
          : t('settings.about.autoCheckDesc')
      }
      checked={view.checked}
      disabled={view.disabled}
      // The env note is the only explanation the user gets: keep it at normal contrast instead of
      // the disabled row's 50% opacity. The switch itself still renders as disabled.
      className={view.lockedByEnv ? 'opacity-100' : undefined}
      onCheckedChange={(enabled) => { void updateChecker.setAutoCheck(enabled) }}
    />
  )
}
