/**
 * Provider plan usage (subscription rate-limit windows), shown next to the permission mode in
 * the composer. Each session is bound to one provider, so the session reports its provider's
 * account usage.
 */

export interface ProviderUsageWindow {
  /** Stable key, e.g. 'five_hour', 'seven_day', 'primary'. */
  id: string;
  /** Short label for the chip: '5h', 'Week', 'Opus week'. */
  label: string;
  /** 0–100. */
  usedPercent: number;
  /** Epoch milliseconds when the window resets, when known. */
  resetsAt?: number;
}

export interface ProviderUsage {
  provider: 'anthropic' | 'codex';
  /** Display name: 'Claude', 'Codex'. */
  providerName: string;
  /** Plan name when known ('max', 'prolite', …). */
  plan?: string;
  windows: ProviderUsageWindow[];
  /** The provider reports the limit as reached. */
  limited?: boolean;
  /** Epoch milliseconds of this snapshot. */
  updatedAt: number;
}

/** Label for a window of `mins` minutes: 300 → '5h', 10080 → 'Week'. */
export function usageWindowLabel(mins: number | null | undefined, fallback: string): string {
  if (!mins || mins <= 0) return fallback;
  if (mins % 10080 === 0) return mins === 10080 ? 'Week' : `${mins / 10080}w`;
  if (mins % 1440 === 0) return `${mins / 1440}d`;
  if (mins % 60 === 0) return `${mins / 60}h`;
  return `${mins}m`;
}

function clampPercent(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : undefined;
}

/** Codex `account/rateLimits` snapshot → ProviderUsage. */
export function codexRateLimitsToUsage(raw: unknown, now = Date.now()): ProviderUsage | null {
  const limits = raw && typeof raw === 'object' ? raw as Record<string, any> : undefined;
  if (!limits) return null;
  const windows: ProviderUsageWindow[] = [];
  for (const key of ['primary', 'secondary'] as const) {
    const window = limits[key];
    const used = clampPercent(window?.usedPercent);
    if (used === undefined) continue;
    windows.push({
      id: key,
      label: usageWindowLabel(window.windowDurationMins, key === 'primary' ? 'Limit' : 'Limit 2'),
      usedPercent: used,
      // Codex sends reset times in epoch seconds.
      ...(typeof window.resetsAt === 'number' && { resetsAt: window.resetsAt * 1000 }),
    });
  }
  if (windows.length === 0) return null;
  return {
    provider: 'codex',
    providerName: 'Codex',
    ...(typeof limits.planType === 'string' && { plan: limits.planType }),
    windows,
    limited: !!limits.rateLimitReachedType,
    updatedAt: now,
  };
}

const CLAUDE_WINDOWS: Array<[key: string, label: string]> = [
  ['five_hour', '5h'], ['seven_day', 'Week'], ['seven_day_opus', 'Opus week'], ['seven_day_sonnet', 'Sonnet week'],
];

/** Claude Agent SDK usage (`rate_limits`) → ProviderUsage. */
export function claudeUsageToUsage(raw: unknown, now = Date.now()): ProviderUsage | null {
  const usage = raw && typeof raw === 'object' ? raw as Record<string, any> : undefined;
  if (!usage?.rate_limits_available || !usage.rate_limits) return null;
  const windows: ProviderUsageWindow[] = [];
  for (const [key, label] of CLAUDE_WINDOWS) {
    const window = usage.rate_limits[key];
    const used = clampPercent(window?.utilization);
    if (used === undefined) continue;
    const resets = typeof window.resets_at === 'string' ? Date.parse(window.resets_at) : NaN;
    windows.push({ id: key, label, usedPercent: used, ...(Number.isFinite(resets) && { resetsAt: resets }) });
  }
  if (windows.length === 0) return null;
  return {
    provider: 'anthropic',
    providerName: 'Claude',
    ...(typeof usage.subscription_type === 'string' && { plan: usage.subscription_type }),
    windows,
    limited: windows.some(w => w.usedPercent >= 100),
    updatedAt: now,
  };
}
