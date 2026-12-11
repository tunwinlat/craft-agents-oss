import { expect, test } from 'bun:test';
import { claudeRateLimitEventToUsage, claudeUsageToUsage, codexRateLimitsToUsage, usageWindowLabel } from '../provider-usage.ts';

test('labels usage windows by length', () => {
  expect([300, 10080, 1440, 90, null].map(m => usageWindowLabel(m, 'Limit'))).toEqual(['5h', 'Week', '1d', '90m', 'Limit']);
});

test('maps a Codex rate-limit snapshot (live shape)', () => {
  expect(codexRateLimitsToUsage({
    limitId: 'codex', primary: { usedPercent: 92, windowDurationMins: 10080, resetsAt: 1797153967 }, secondary: null,
    planType: 'prolite', rateLimitReachedType: null,
  }, 1)).toEqual({
    provider: 'codex', providerName: 'Codex', plan: 'prolite', limited: false, updatedAt: 1,
    windows: [{ id: 'primary', label: 'Week', usedPercent: 92, resetsAt: 1797153967000 }],
  });
  expect(codexRateLimitsToUsage({ primary: { usedPercent: 100, windowDurationMins: 300 }, rateLimitReachedType: 'primary' })?.limited).toBe(true);
  expect(codexRateLimitsToUsage({ primary: null, secondary: null })).toBeNull();
});

test('maps Claude plan usage; API-key sessions have none', () => {
  expect(claudeUsageToUsage({
    subscription_type: 'max', rate_limits_available: true,
    rate_limits: { five_hour: { utilization: 34.4, resets_at: '2026-12-11T12:00:00Z' }, seven_day: { utilization: 61, resets_at: null }, seven_day_opus: null },
  }, 1)).toEqual({
    provider: 'anthropic', providerName: 'Claude', plan: 'max', limited: false, updatedAt: 1,
    windows: [
      { id: 'five_hour', label: '5h', usedPercent: 34.4, resetsAt: Date.parse('2026-12-11T12:00:00Z') },
      { id: 'seven_day', label: 'Week', usedPercent: 61 },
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
      { id: 'five_hour', label: '5h', usedPercent: 28, resetsAt: 1796980200000 },
      { id: 'seven_day', label: 'Week', usedPercent: 11, resetsAt: 1797246000000 },
    ],
  });
  // Older events without unifiedWindows still give the window they describe.
  expect(claudeRateLimitEventToUsage({ status: 'rejected', rateLimitType: 'seven_day', utilization: 1, resetsAt: 10 })?.windows)
    .toEqual([{ id: 'seven_day', label: 'Week', usedPercent: 100, resetsAt: 10000 }]);
  expect(claudeRateLimitEventToUsage({ status: 'rejected', rateLimitType: 'seven_day', utilization: 1 })?.limited).toBe(true);
});
