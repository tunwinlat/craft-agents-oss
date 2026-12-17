/**
 * OrchestratorLedger: the one-line view of the project's STATE.md under the live strip.
 *
 * Collapsed: the first few non-empty lines as one truncated row of plain text. A disclosure button
 * expands the full ledger (read-only). STATE.md is written by agents, so everything is rendered as
 * React text: no markdown, links, images or HTML (same stance as the team report cards).
 * On narrow panels (< 40rem) only the title row and the disclosure remain: the preview text hides,
 * the full ledger is one tap away.
 */
import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { ChevronRight, NotebookText } from 'lucide-react'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'
import { buildLedgerPreview, type LedgerState } from './orchestrator-console'

export interface OrchestratorLedgerProps {
  state: LedgerState
  /** Start expanded (fixtures and tests) */
  defaultOpen?: boolean
  className?: string
}

export function OrchestratorLedger({ state, defaultOpen = false, className }: OrchestratorLedgerProps) {
  const { t } = useTranslation()
  const [open, setOpen] = React.useState(defaultOpen)
  const bodyId = React.useId()
  const preview = React.useMemo(() => (state.status === 'ready' ? buildLedgerPreview(state.markdown) : null), [state])

  // No way to read the ledger (older server): leave the space as it was
  if (state.status === 'unavailable') return null

  const title = t('orchestrator.ledger.title')
  const expandable = state.status === 'ready'

  return (
    <section aria-label={title} className={cn('shrink-0 border-b border-subtle px-3 py-1 text-label', className)}>
      <div className="flex min-w-0 items-center gap-1.5">
        {expandable ? (
          <button
            type="button"
            aria-expanded={open}
            aria-controls={open ? bodyId : undefined}
            aria-label={open ? t('orchestrator.ledger.collapse') : t('orchestrator.ledger.expand')}
            onClick={() => setOpen(v => !v)}
            className="inline-flex size-5 shrink-0 items-center justify-center rounded text-tertiary hover:bg-fill-hover hover:text-foreground focus-visible:outline focus-visible:outline-2"
          >
            <ChevronRight aria-hidden="true" className={cn('size-3.5 transition-transform motion-reduce:transition-none', open && 'rotate-90')} />
          </button>
        ) : (
          <NotebookText aria-hidden="true" className="ml-0.5 size-3.5 shrink-0 text-tertiary" />
        )}
        <span className="shrink-0 font-medium text-secondary">{title}</span>
        {state.status === 'loading' && <Skeleton className="h-3 w-48 max-w-full" />}
        {state.status === 'empty' && <span className="min-w-0 truncate text-tertiary">{t('orchestrator.ledger.empty')}</span>}
        {state.status === 'error' && <span role="status" className="min-w-0 truncate text-tertiary">{t('orchestrator.ledger.error')}</span>}
        {preview && !open && (
          <span className="min-w-0 flex-1 truncate text-tertiary @max-[40rem]/panel:hidden" title={preview.lines.join('\n')}>
            {preview.lines.join(' · ')}{preview.hasMore ? ' …' : ''}
          </span>
        )}
      </div>
      {preview && open && (
        // Focusable so the keyboard can scroll a long ledger
        <div
          id={bodyId}
          role="region"
          aria-label={title}
          tabIndex={0}
          className="mt-1 max-h-48 overflow-y-auto whitespace-pre-wrap break-words rounded-md border border-subtle bg-fill-hover/40 px-2.5 py-1.5 font-mono text-label-sm text-secondary focus-visible:outline focus-visible:outline-2"
        >
          {preview.full}
        </div>
      )}
    </section>
  )
}
