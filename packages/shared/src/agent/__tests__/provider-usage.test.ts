import { expect, test } from 'bun:test';
import {
  claudeRateLimitEventToUsage, claudeUsageToUsage, codexRateLimitsToUsage, expireProviderUsage, mergeProviderUsage, sameProviderUsage,
  type ProviderUsage,
} from '../provider-usage.ts';

const HOUR = 3_600_000;

test('maps a Codex rate-limit snapshot (live shape): window ids and length, no display text', () => {
  expect(codexRateLimitsToUsage({
    limitId: 'codex', primary: { usedPercent: 92, windowDurationMins: 10080, resetsAt: 1797153967 }, secondary: null,
    planType: 'prolite', rateLimitReachedType: null,
  }, 1)).toEqual({
    provider: 'codex', providerName: 'Codex', plan: 'prolite', limited: false, updatedAt: 1,
    windows: [{ id: 'primary', windowMins: 10080, usedPercent: 92, resetsAt: 1797153967000 }],
  });
  const reached = codexRateLimitsToUsage({ primary: { usedPercent: 100, windowDurationMins: 300 }, rateLimitReachedType: 'primary' });
  expect(reached?.limited).toBe(true);
  expect(reached?.windows[0]?.limited).toBe(true);
  expect(codexRateLimitsToUsage({ primary: null, secondary: null })).toBeNull();
});

test('maps Claude plan usage; API-key sessions have none', () => {
  expect(claudeUsageToUsage({
    subscription_type: 'max', rate_limits_available: true,
    rate_limits: { five_hour: { utilization: 34.4, resets_at: '2026-12-11T12:00:00Z' }, seven_day: { utilization: 61, resets_at: null }, seven_day_opus: null },
  }, 1)).toEqual({
    provider: 'anthropic', providerName: 'Claude', plan: 'max', limited: false, updatedAt: 1,
    windows: [
      { id: 'five_hour', usedPercent: 34.4, resetsAt: Date.parse('2026-12-11T12:00:00Z') },
      { id: 'seven_day', usedPercent: 61 },
    ],
  });
  expect(claudeUsageToUsage({ rate_limits_available: false, rate_limits: null })).toBeNull();
});

test('maps the Claude rate_limit_event (live shape: fractions, epoch seconds, every window)', () => {
  expect(claudeRateLimitEventToUsage({
    status: 'allowed', resetsAt: 1796980200, rateLimitType: 'five_hour', overageStatus: 'rejected',
    unifiedWindows: {
      five_hour: { utilization: 0.28, resetsAt: 1796980200, status: 'allowed' },
      seven_day: { utilization: 0.11, resetsAt: 1797246000, status: 'allowed' },
    },
  }, 1)).toEqual({
    provider: 'anthropic', providerName: 'Claude', limited: false, updatedAt: 1,
    windows: [
      { id: 'five_hour', usedPercent: 28, resetsAt: 1796980200000 },
      { id: 'seven_day', usedPercent: 11, resetsAt: 1797246000000 },
    ],
    overage: { status: 'rejected' },
  });
  // Older events without unifiedWindows still give the window they describe.
  expect(claudeRateLimitEventToUsage({ status: 'rejected', rateLimitType: 'seven_day', utilization: 1, resetsAt: 10 })?.windows)
    .toEqual([{ id: 'seven_day', usedPercent: 100, resetsAt: 10000, limited: true }]);
  expect(claudeRateLimitEventToUsage({ status: 'rejected', rateLimitType: 'seven_day', utilization: 1 })?.limited).toBe(true);
});

test('utilization is always a fraction: 1.04 is 104%, not 1%, and 0.01 is 1%', () => {
  const windows = (utilization: number) => claudeRateLimitEventToUsage({ status: 'allowed', rateLimitType: 'seven_day', utilization })?.windows;
  expect(windows(1.04)?.[0]?.usedPercent).toBe(104);
  expect(windows(1.04)?.[0]?.limited).toBe(true);
  expect(windows(1)?.[0]?.usedPercent).toBe(100);
  expect(windows(0.01)?.[0]?.usedPercent).toBe(1);
  expect(windows(0)?.[0]?.usedPercent).toBe(0);
  expect(windows(-1)?.[0]?.usedPercent).toBe(0);
});

test('overage windows and status are surfaced', () => {
  const usage = claudeRateLimitEventToUsage({
    status: 'allowed', rateLimitType: 'overage', utilization: 0.4, resetsAt: 2000,
    isUsingOverage: true, overageStatus: 'allowed_warning', overageResetsAt: 3000,
    unifiedWindows: { seven_day: { utilization: 0.9, resetsAt: 1000, status: 'allowed' }, seven_day_overage_included: { utilization: 0.5, resetsAt: 1000 } },
  }, 1);
  expect(usage?.windows.map(w => [w.id, w.usedPercent])).toEqual([['seven_day', 90], ['seven_day_overage_included', 50], ['overage', 40]]);
  expect(usage?.overage).toEqual({ status: 'allowed_warning', inUse: true, resetsAt: 3000000 });
  expect(usage?.limited).toBe(false);
  // An event with only overage state is a partial snapshot (no windows); events with nothing usable give none.
  expect(claudeRateLimitEventToUsage({ status: 'allowed', overageStatus: 'allowed' }, 1)).toEqual({
    provider: 'anthropic', providerName: 'Claude', windows: [], limited: false, overage: { status: 'allowed' }, updatedAt: 1,
  });
  expect(claudeRateLimitEventToUsage({ status: 'allowed' })).toBeNull();
  expect(claudeRateLimitEventToUsage({ status: 'allowed', rateLimitType: 'five_hour', utilization: 0.1, overageStatus: 'allowed' })?.overage)
    .toEqual({ status: 'allowed' });
});

test('a single-window event without unifiedWindows merges into the previous snapshot by id', () => {
  const now = Date.now();
  const first = claudeRateLimitEventToUsage({
    status: 'allowed', rateLimitType: 'five_hour', utilization: 0.28, resetsAt: (now + HOUR) / 1000,
    unifiedWindows: {
      five_hour: { utilization: 0.28, resetsAt: (now + HOUR) / 1000 },
      seven_day: { utilization: 0.11, resetsAt: (now + 24 * HOUR) / 1000 },
    },
  }, now)!;
  const event = claudeRateLimitEventToUsage({ status: 'allowed', rateLimitType: 'five_hour', utilization: 0.35, resetsAt: (now + HOUR) / 1000 }, now + 1000)!;
  expect(event.windows.map(w => w.id)).toEqual(['five_hour']); // the event alone is partial
  const merged = mergeProviderUsage(first, event);
  expect(merged.windows.map(w => [w.id, w.usedPercent])).toEqual([['five_hour', 35], ['seven_day', 11]]);
  expect(merged.updatedAt).toBe(now + 1000);
  // Another single-window event for the week keeps the 5-hour window instead of flipping the chip.
  const week = claudeRateLimitEventToUsage({ status: 'allowed', rateLimitType: 'seven_day', utilization: 0.12, resetsAt: (now + 24 * HOUR) / 1000 }, now + 2000)!;
  expect(mergeProviderUsage(merged, week).windows.map(w => [w.id, w.usedPercent])).toEqual([['five_hour', 35], ['seven_day', 12]]);
});

test('merging: an allowed event clears an earlier limit on the same window; other providers replace', () => {
  const now = Date.now();
  const limited: ProviderUsage = {
    provider: 'anthropic', providerName: 'Claude', updatedAt: now, limited: true,
    windows: [{ id: 'five_hour', usedPercent: 100, limited: true, resetsAt: now + HOUR }],
  };
  const allowed = claudeRateLimitEventToUsage({ status: 'allowed', rateLimitType: 'five_hour', utilization: 0.05, resetsAt: (now + 5 * HOUR) / 1000 }, now + 1)!;
  expect(mergeProviderUsage(limited, allowed).limited).toBe(false);
  const codex = codexRateLimitsToUsage({ primary: { usedPercent: 3, windowDurationMins: 300 } }, now)!;
  expect(mergeProviderUsage(limited, codex)).toBe(codex);
  expect(mergeProviderUsage(null, allowed)).toBe(allowed);
});

test('a snapshot whose window has already reset is no longer limited', () => {
  const now = 1_000_000_000_000;
  const stale: ProviderUsage = {
    provider: 'anthropic', providerName: 'Claude', updatedAt: now - 6 * HOUR, limited: true,
    windows: [
      { id: 'five_hour', usedPercent: 100, limited: true, resetsAt: now - HOUR },
      { id: 'seven_day', usedPercent: 40, resetsAt: now + 24 * HOUR },
    ],
  };
  const fresh = expireProviderUsage(stale, now)!;
  expect(fresh.windows.map(w => w.id)).toEqual(['seven_day']);
  expect(fresh.limited).toBe(false);
  expect(fresh.updatedAt).toBe(stale.updatedAt); // expiry never re-stamps the snapshot
  expect(expireProviderUsage({ ...stale, windows: [stale.windows[0]!] }, now)).toBeNull();
  expect(expireProviderUsage(stale, now - 7 * HOUR)).toBe(stale); // nothing expired: same object
  // A limit that is still in force stays.
  const still = { ...stale, windows: [{ ...stale.windows[0]!, resetsAt: now + HOUR }] };
  expect(expireProviderUsage(still, now)?.limited).toBe(true);
  expect(expireProviderUsage(null, now)).toBeNull();
});

test('sameProviderUsage ignores the snapshot time only', () => {
  const a = codexRateLimitsToUsage({ primary: { usedPercent: 3, windowDurationMins: 300 } }, 1)!;
  expect(sameProviderUsage(a, { ...a, updatedAt: 99 })).toBe(true);
  expect(sameProviderUsage(a, { ...a, windows: [{ ...a.windows[0]!, usedPercent: 4 }] })).toBe(false);
  expect(sameProviderUsage(null, null)).toBe(true);
  expect(sameProviderUsage(a, null)).toBe(false);
});
