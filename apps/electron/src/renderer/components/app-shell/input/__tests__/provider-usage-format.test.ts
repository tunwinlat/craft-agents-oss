import { describe, expect, it } from 'bun:test'
import type { ProviderUsage } from '@craft-agent/shared/agent/provider-usage'
import { formatClock, formatResetsIn, usagePushConcerns, usageWindowLabelKey, visibleUsage } from '../provider-usage-format'

const HOUR = 3_600_000
const NOW = 1_800_000_000_000

describe('usageWindowLabelKey', () => {
  it('names Claude windows by id', () => {
    expect(usageWindowLabelKey({ id: 'five_hour' })).toEqual({ key: 'chat.usage.window.five_hour' })
    expect(usageWindowLabelKey({ id: 'overage' })).toEqual({ key: 'chat.usage.window.overage' })
  })
  it('names Codex windows by length', () => {
    expect(usageWindowLabelKey({ id: 'primary', windowMins: 10080 })).toEqual({ key: 'chat.usage.window.week' })
    expect(usageWindowLabelKey({ id: 'primary', windowMins: 20160 })).toEqual({ key: 'chat.usage.window.weeks', values: { value: 2 } })
    expect(usageWindowLabelKey({ id: 'primary', windowMins: 1440 })).toEqual({ key: 'chat.usage.window.days', values: { value: 1 } })
    expect(usageWindowLabelKey({ id: 'primary', windowMins: 300 })).toEqual({ key: 'chat.usage.window.hours', values: { value: 5 } })
    expect(usageWindowLabelKey({ id: 'secondary', windowMins: 90 })).toEqual({ key: 'chat.usage.window.minutes', values: { value: 90 } })
    expect(usageWindowLabelKey({ id: 'secondary' })).toEqual({ key: 'chat.usage.window.secondary' })
  })
})

describe('visibleUsage (defensive expiry in the chip)', () => {
  const usage: ProviderUsage = {
    provider: 'anthropic', providerName: 'Claude', limited: true, updatedAt: NOW - 6 * HOUR,
    windows: [
      { id: 'five_hour', usedPercent: 100, limited: true, resetsAt: NOW - HOUR },
      { id: 'seven_day', usedPercent: 40, resetsAt: NOW + HOUR },
    ],
  }
  it('drops a reset window and recomputes limited', () => {
    const shown = visibleUsage(usage, NOW)!
    expect(shown.windows.map(w => w.id)).toEqual(['seven_day'])
    expect(shown.limited).toBe(false)
    expect(shown.updatedAt).toBe(usage.updatedAt)
  })
  it('returns the same object when nothing expired, and handles null / all expired', () => {
    expect(visibleUsage(usage, NOW - 2 * HOUR)).toBe(usage)
    expect(visibleUsage(null, NOW)).toBeNull()
    expect(visibleUsage(usage, NOW + 2 * HOUR)).toBeNull() // Claude: nothing current left
    const codex: ProviderUsage = { ...usage, provider: 'codex', providerName: 'Codex' }
    expect(visibleUsage(codex, NOW + 2 * HOUR)).toMatchObject({ provider: 'codex', windows: [] }) // keeps the chip reachable
  })
})

describe('time formatting', () => {
  it('uses Intl.RelativeTimeFormat in the requested language', () => {
    expect(formatResetsIn(NOW + 30 * 60_000, NOW, 'en')).toBe('in 30 minutes')
    expect(formatResetsIn(NOW + 3 * HOUR, NOW, 'en')).toBe('in 3 hours')
    expect(formatResetsIn(NOW + 72 * HOUR, NOW, 'en')).toBe('in 3 days')
    expect(formatResetsIn(NOW + 3 * HOUR, NOW, 'de')).toBe('in 3 Stunden')
  })
  it('formats the clock time', () => {
    expect(formatClock(new Date(2026, 11, 18, 9, 5).getTime(), 'en-GB')).toBe('09:05')
  })
})

describe('usagePushConcerns', () => {
  it('ignores pushes for another connection, refetches for the same one or when the chip does not know its own', () => {
    expect(usagePushConcerns('conn-a', 'conn-a')).toBe(true)
    expect(usagePushConcerns('conn-b', 'conn-a')).toBe(false)
    expect(usagePushConcerns('conn-b', undefined)).toBe(true)
    expect(usagePushConcerns(undefined, 'conn-a')).toBe(true)
  })
})
