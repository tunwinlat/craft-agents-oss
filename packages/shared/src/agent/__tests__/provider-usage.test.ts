import { expect, test } from 'bun:test';
import { claudeUsageToUsage, codexRateLimitsToUsage, usageWindowLabel } from '../provider-usage.ts';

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
