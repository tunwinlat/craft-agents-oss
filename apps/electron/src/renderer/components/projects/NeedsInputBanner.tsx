/**
 * NeedsInputBanner: team/member sessions blocked on a permission prompt. They are hidden from lists,
 * so the project space says so right under the command bar and offers Open for the first few.
 */
import { useTranslation } from 'react-i18next'
import { Hand } from 'lucide-react'
import { Button } from '@/components/ui/button'

export interface NeedsInputBannerProps {
  sessions: ReadonlyArray<{ id: string; title: string }>
  onOpen: (sessionId: string) => void
}

export function NeedsInputBanner({ sessions, onOpen }: NeedsInputBannerProps) {
  const { t } = useTranslation()
  if (sessions.length === 0) return null
  return (
    <div role="status" className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-subtle bg-info/10 px-3 py-1.5 text-label text-info">
      <Hand aria-hidden="true" className="size-3.5 shrink-0" />
      <span className="font-medium">{t('projectSpace.needsInputBanner', { count: sessions.length })}</span>
      {sessions.slice(0, 3).map(s => (
        <Button key={s.id} size="sm" variant="secondary" onClick={() => onOpen(s.id)} aria-label={`${t('projectSpace.open')}: ${s.title}`}>
          <span className="max-w-[16ch] truncate">{s.title}</span>
        </Button>
      ))}
    </div>
  )
}
