import type { ProviderUsage, ProviderUsageWindow } from '@craft-agent/shared/agent/provider-usage'

/** i18n key (and interpolation values) for a window's label; resolve with `t()` in the component. */
export function usageWindowLabelKey(window: Pick<ProviderUsageWindow, 'id' | 'windowMins'>): { key: string; values?: { value: number } } {
  const mins = window.windowMins
  if (mins && mins > 0) {
    if (mins === 10080) return { key: 'chat.usage.window.week' }
    if (mins % 10080 === 0) return { key: 'chat.usage.window.weeks', values: { value: mins / 10080 } }
    if (mins % 1440 === 0) return { key: 'chat.usage.window.days', values: { value: mins / 1440 } }
    if (mins % 60 === 0) return { key: 'chat.usage.window.hours', values: { value: mins / 60 } }
    return { key: 'chat.usage.window.minutes', values: { value: mins } }
  }
  return { key: `chat.usage.window.${window.id}` }
}

/**
 * Defensive client-side expiry: windows whose reset time has passed no longer describe the current
 * period (the server drops them too, but a snapshot can sit in the chip while time passes).
 */
export function visibleUsage(usage: ProviderUsage | null, now: number): ProviderUsage | null {
  if (!usage) return null
  const windows = usage.windows.filter(w => w.resetsAt === undefined || w.resetsAt > now)
  if (windows.length === usage.windows.length) return usage
  if (windows.length === 0) return { ...usage, windows: [], limited: false }
  return { ...usage, windows, limited: windows.some(w => w.limited) }
}

/** "in 3 hours" / "in 2 days" in the user's language, from the time left until a reset. */
export function formatResetsIn(resetsAt: number, now: number, locale: string | undefined): string {
  const mins = Math.max(1, Math.round((resetsAt - now) / 60_000))
  const rtf = new Intl.RelativeTimeFormat(locale, { numeric: 'always', style: 'long' })
  if (mins < 60) return rtf.format(mins, 'minute')
  const hours = Math.round(mins / 60)
  if (hours < 48) return rtf.format(hours, 'hour')
  return rtf.format(Math.round(hours / 24), 'day')
}

/** Local "HH:MM" in the user's language. */
export function formatClock(timestamp: number, locale: string | undefined): string {
  return new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' }).format(timestamp)
}
