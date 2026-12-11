import * as React from 'react'
import { Gauge } from 'lucide-react'
import type { ProviderUsage, ProviderUsageWindow } from '@craft-agent/shared/agent/provider-usage'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { cn } from '@/lib/utils'

const REFRESH_MS = 2 * 60_000

function tone(usage: ProviderUsage, top: ProviderUsageWindow): string {
  if (usage.limited || top.usedPercent >= 90) return 'bg-destructive-tint text-destructive'
  if (top.usedPercent >= 75) return 'bg-fill-hover text-warning'
  return 'bg-fill-hover text-secondary'
}

function barTone(percent: number): string {
  if (percent >= 90) return 'bg-destructive'
  if (percent >= 75) return 'bg-warning'
  return 'bg-accent'
}

function resetsIn(resetsAt: number | undefined, now: number): string | null {
  if (!resetsAt) return null
  const ms = resetsAt - now
  if (ms <= 0) return 'resets now'
  const mins = Math.round(ms / 60_000)
  const days = Math.floor(mins / 1440)
  const hours = Math.floor((mins % 1440) / 60)
  const minutes = mins % 60
  if (days > 0) return `resets in ${days}d ${hours}h`
  if (hours > 0) return `resets in ${hours}h ${minutes}m`
  return `resets in ${minutes}m`
}

/** Load the session provider's plan usage; refresh when a turn ends and every few minutes. */
export function useProviderUsage(sessionId: string | undefined, isProcessing: boolean): ProviderUsage | null {
  const [usage, setUsage] = React.useState<ProviderUsage | null>(null)
  const refresh = React.useCallback(async () => {
    if (!sessionId || typeof window.electronAPI?.getProviderUsage !== 'function') return
    try {
      setUsage(await window.electronAPI.getProviderUsage(sessionId))
    } catch {
      // Usage is informational; keep the last value.
    }
  }, [sessionId])

  React.useEffect(() => {
    setUsage(null)
    void refresh()
    const timer = setInterval(() => { if (document.visibilityState === 'visible') void refresh() }, REFRESH_MS)
    return () => clearInterval(timer)
  }, [refresh])

  // A finished turn is when usage moves.
  const wasProcessing = React.useRef(isProcessing)
  React.useEffect(() => {
    if (wasProcessing.current && !isProcessing) void refresh()
    wasProcessing.current = isProcessing
  }, [isProcessing, refresh])

  return usage
}

interface ProviderUsageChipProps {
  sessionId?: string
  isProcessing?: boolean
  /** Icon + percent only (narrow composer). */
  compact?: boolean
}

/**
 * Plan usage of the session's provider (Claude 5-hour/weekly, Codex windows), shown left of the
 * permission mode. Shows the most-used window; tap for every window and its reset time.
 */
export function ProviderUsageChip({ sessionId, isProcessing = false, compact = false }: ProviderUsageChipProps) {
  const usage = useProviderUsage(sessionId, isProcessing)
  const [open, setOpen] = React.useState(false)
  if (!usage || usage.windows.length === 0) return null

  const top = usage.windows.reduce((a, b) => (b.usedPercent > a.usedPercent ? b : a))
  const now = Date.now()
  const label = `${top.label} ${Math.round(top.usedPercent)}%`

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={`${usage.providerName} usage: ${usage.windows.map(w => `${w.label} ${Math.round(w.usedPercent)}%`).join(', ')}`}
          className={cn(
            'input-toolbar-btn motion-press state-overlay inline-flex h-control shrink-0 items-center gap-1 rounded-full px-2',
            'text-label font-medium tabular-nums select-none',
            tone(usage, top),
          )}
        >
          <Gauge className="size-3.5 shrink-0" />
          <span className={cn(compact ? 'hidden' : '@max-[28rem]/panel:hidden')}>{label}</span>
          {compact && <span>{Math.round(top.usedPercent)}%</span>}
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-64 p-3" align="end" side="top">
        <div className="mb-2 flex items-baseline justify-between gap-2">
          <span className="text-copy font-medium">{usage.providerName} usage</span>
          {usage.plan && <span className="text-label text-tertiary capitalize">{usage.plan}</span>}
        </div>
        <div className="flex flex-col gap-2.5">
          {usage.windows.map(window => (
            <div key={window.id} className="flex flex-col gap-1">
              <div className="flex items-baseline justify-between gap-2 text-label">
                <span className="font-medium">{window.label}</span>
                <span className="tabular-nums text-secondary">{Math.round(window.usedPercent)}% used</span>
              </div>
              <div className="h-1.5 overflow-hidden rounded-full bg-fill-hover">
                <div className={cn('h-full rounded-full', barTone(window.usedPercent))} style={{ width: `${Math.max(2, window.usedPercent)}%` }} />
              </div>
              {resetsIn(window.resetsAt, now) && (
                <span className="text-label text-tertiary">{resetsIn(window.resetsAt, now)}</span>
              )}
            </div>
          ))}
        </div>
        {usage.limited && <p className="mt-2 text-label text-destructive">Limit reached — new requests may be refused until it resets.</p>}
      </PopoverContent>
    </Popover>
  )
}
