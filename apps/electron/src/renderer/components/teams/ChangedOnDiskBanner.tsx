/**
 * ChangedOnDiskBanner — shown in the profile and team editors when the profile or team changed
 * elsewhere (an agent, the add-member popup, another window) while the dialog was open (#25).
 * Reload re-snapshots and discards the draft; Keep editing dismisses it. Either way, Save writes only
 * the fields the user changed, so the other change is kept.
 */
import { useTranslation } from 'react-i18next'
import { RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'

export function ChangedOnDiskBanner({ onReload, onKeepEditing, disabled }: {
  onReload: () => void
  onKeepEditing: () => void
  disabled?: boolean
}) {
  const { t } = useTranslation()
  return (
    <div
      role="status"
      className="mx-5 mb-3 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md bg-info-tint px-3 py-2 text-label-sm text-info"
    >
      <RefreshCw aria-hidden="true" className="size-3.5 shrink-0" />
      <span className="min-w-0 flex-1">
        {t('teams.changedOnDisk', 'This was changed elsewhere while you were editing. Saving keeps those changes, except in fields you edited.')}
      </span>
      <div className="flex shrink-0 gap-1.5">
        <Button type="button" size="sm" variant="ghost" onClick={onKeepEditing} disabled={disabled}>
          {t('teams.keepEditing', 'Keep editing')}
        </Button>
        <Button type="button" size="sm" variant="secondary" onClick={onReload} disabled={disabled}>
          {t('teams.reload', 'Reload')}
        </Button>
      </div>
    </div>
  )
}
