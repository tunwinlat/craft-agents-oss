/**
 * Provider plan usage (subscription rate-limit windows), shown next to the permission mode in
 * the composer. Each session is bound to one provider, so the session reports its provider's
 * account usage.
 *
 * The mappers return window ids (and the window length for Codex), never display text: the
 * renderer translates the labels.
 */

export interface ProviderUsageWindow {
  /**
   * Stable key: 'five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet',
   * 'seven_day_overage_included', 'overage' (Claude); 'primary', 'secondary' (Codex).
   */
  id: string;
  /** Window length in minutes, when the provider reports it (Codex). */
  windowMins?: number;
  /**
   * Percent of the window used. 0–100 normally; above 100 when the provider reports more than
   * the limit (Claude overage, e.g. 1.04 → 104).
   */
  usedPercent: number;
  /** Epoch milliseconds when the window resets, when known. */
  resetsAt?: number;
  /** This window is the one that is exhausted or rejecting requests. */
  limited?: boolean;
}

/** Claude "extra usage" (overage) state, from the rate-limit event. */
export interface ProviderUsageOverage {
  status?: 'allowed' | 'allowed_warning' | 'rejected';
  /** The account is currently spending overage. */
  inUse?: boolean;
  /** Epoch milliseconds when the overage period resets, when known. */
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
  overage?: ProviderUsageOverage;
  /** Epoch milliseconds when the provider last reported this snapshot (never re-stamped by a cache). */
  updatedAt: number;
}

/** How long a Codex snapshot counts as recent: pushes keep it current, a read is only a fallback. */
export const CODEX_USAGE_TTL_MS = 5 * 60_000;

/** Largest percent we keep: the fraction → percent conversion can legitimately pass 100. */
const MAX_PERCENT = 1000;

function clampPercent(value: unknown, max = 100): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(max, value)) : undefined;
}

/** Codex `account/rateLimits` snapshot → ProviderUsage. */
export function codexRateLimitsToUsage(raw: unknown, now = Date.now()): ProviderUsage | null {
  const limits = raw && typeof raw === 'object' ? raw as Record<string, any> : undefined;
  if (!limits) return null;
  const reached = typeof limits.rateLimitReachedType === 'string' ? limits.rateLimitReachedType : undefined;
  const windows: ProviderUsageWindow[] = [];
  for (const key of ['primary', 'secondary'] as const) {
    const window = limits[key];
    const used = clampPercent(window?.usedPercent);
    if (used === undefined) continue;
    const mins = typeof window.windowDurationMins === 'number' && window.windowDurationMins > 0 ? window.windowDurationMins : undefined;
    windows.push({
      id: key,
      ...(mins !== undefined && { windowMins: mins }),
      usedPercent: used,
      // Codex sends reset times in epoch seconds.
      ...(typeof window.resetsAt === 'number' && { resetsAt: window.resetsAt * 1000 }),
      ...((reached === key || used >= 100) && { limited: true }),
    });
  }
  if (windows.length === 0) return null;
  return {
    provider: 'codex',
    providerName: 'Codex',
    ...(typeof limits.planType === 'string' && { plan: limits.planType }),
    windows,
    limited: !!reached,
    updatedAt: now,
  };
}

const CLAUDE_WINDOWS = [
  'five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet', 'seven_day_overage_included', 'overage',
] as const;

/** Claude Agent SDK usage (`rate_limits`) → ProviderUsage. */
export function claudeUsageToUsage(raw: unknown, now = Date.now()): ProviderUsage | null {
  const usage = raw && typeof raw === 'object' ? raw as Record<string, any> : undefined;
  if (!usage?.rate_limits_available || !usage.rate_limits) return null;
  const windows: ProviderUsageWindow[] = [];
  for (const key of CLAUDE_WINDOWS) {
    const window = usage.rate_limits[key];
    const used = clampPercent(window?.utilization, MAX_PERCENT);
    if (used === undefined) continue;
    const resets = typeof window.resets_at === 'string' ? Date.parse(window.resets_at) : NaN;
    windows.push({
      id: key,
      usedPercent: used,
      ...(Number.isFinite(resets) && { resetsAt: resets }),
      ...(used >= 100 && { limited: true }),
    });
  }
  if (windows.length === 0) return null;
  return {
    provider: 'anthropic',
    providerName: 'Claude',
    ...(typeof usage.subscription_type === 'string' && { plan: usage.subscription_type }),
    windows,
    limited: windows.some(w => w.limited),
    updatedAt: now,
  };
}

const OVERAGE_STATUSES = new Set(['allowed', 'allowed_warning', 'rejected']);

/**
 * Claude Agent SDK `rate_limit_event.rate_limit_info` → ProviderUsage. Utilization there is always
 * a fraction (0.28 = 28%, 1.04 = 104%) and reset times are epoch seconds. `unifiedWindows` (only in
 * the bundled CLI, not the public SDK type) lists every window; without it the event describes
 * just `rateLimitType`, so the result is partial: merge it into the previous snapshot with
 * {@link mergeProviderUsage}.
 */
export function claudeRateLimitEventToUsage(raw: unknown, now = Date.now()): ProviderUsage | null {
  const info = raw && typeof raw === 'object' ? raw as Record<string, any> : undefined;
  if (!info) return null;
  const toPercent = (u: unknown) => {
    const n = clampPercent(typeof u === 'number' ? u * 100 : u, MAX_PERCENT);
    return n === undefined ? undefined : Math.round(n * 10) / 10;
  };
  const windows: ProviderUsageWindow[] = [];
  const unified = info.unifiedWindows && typeof info.unifiedWindows === 'object' ? info.unifiedWindows as Record<string, any> : {};
  for (const key of CLAUDE_WINDOWS) {
    const window = unified[key] ?? (info.rateLimitType === key ? { utilization: info.utilization, resetsAt: info.resetsAt, status: info.status } : undefined);
    const used = toPercent(window?.utilization);
    if (used === undefined) continue;
    windows.push({
      id: key,
      usedPercent: used,
      ...(typeof window.resetsAt === 'number' && { resetsAt: window.resetsAt * 1000 }),
      ...((window.status === 'rejected' || used >= 100) && { limited: true }),
    });
  }
  const overageStatus = OVERAGE_STATUSES.has(info.overageStatus) ? info.overageStatus as ProviderUsageOverage['status'] : undefined;
  const inUse = info.isUsingOverage === true || info.overageInUse === true;
  const overage: ProviderUsageOverage | undefined = overageStatus || inUse
    ? {
      ...(overageStatus && { status: overageStatus }),
      ...(inUse && { inUse: true }),
      ...(typeof info.overageResetsAt === 'number' && { resetsAt: info.overageResetsAt * 1000 }),
    }
    : undefined;
  if (windows.length === 0 && !overage) return null;
  const rejected = info.status === 'rejected' || Object.values(unified).some(w => w?.status === 'rejected');
  return {
    provider: 'anthropic',
    providerName: 'Claude',
    windows,
    limited: rejected || windows.some(w => w.limited),
    ...(overage && { overage }),
    updatedAt: now,
  };
}

/**
 * Drop windows whose reset time has passed: their utilization belongs to the previous period and
 * the provider has not reported a new one. `limited` is recomputed from the windows that remain
 * (it only changes when a window was dropped). Returns null when nothing is left to show.
 */
export function expireProviderUsage(usage: ProviderUsage | null | undefined, now = Date.now()): ProviderUsage | null {
  if (!usage) return null;
  const windows = usage.windows.filter(w => w.resetsAt === undefined || w.resetsAt > now);
  const overageExpired = usage.overage?.resetsAt !== undefined && usage.overage.resetsAt <= now;
  if (windows.length === usage.windows.length && !overageExpired) return usage;
  const { overage: _overage, ...rest } = usage;
  const overage = overageExpired ? undefined : usage.overage;
  if (windows.length === 0) return null;
  return {
    ...rest,
    windows,
    ...(overage && { overage }),
    ...(windows.length < usage.windows.length && { limited: windows.some(w => w.limited) }),
  };
}

/**
 * Merge a newer, possibly partial snapshot into the previous one: windows are matched by id (the
 * newer one wins, the rest are kept) and expired windows of the previous snapshot are dropped.
 * `limited` comes from the merged windows, so an 'allowed' event for the 5-hour window clears a
 * stale limit on it. A different provider replaces the old snapshot.
 */
export function mergeProviderUsage(prev: ProviderUsage | null | undefined, next: ProviderUsage): ProviderUsage {
  const base = prev && prev.provider === next.provider ? expireProviderUsage(prev, next.updatedAt) : null;
  if (!base) return next;
  const byId = new Map(base.windows.map(w => [w.id, w]));
  for (const w of next.windows) byId.set(w.id, w);
  const order = new Map<string, number>(CLAUDE_WINDOWS.map((id, i) => [id, i]));
  const windows = [...byId.values()].sort((a, b) =>
    (order.get(a.id) ?? 100) - (order.get(b.id) ?? 100) || a.id.localeCompare(b.id));
  const overage = next.overage ?? base.overage;
  const plan = next.plan ?? base.plan;
  return {
    provider: next.provider,
    providerName: next.providerName,
    ...(plan && { plan }),
    windows,
    limited: windows.some(w => w.limited) || next.limited === true,
    ...(overage && { overage }),
    updatedAt: next.updatedAt,
  };
}

/** Same displayed content, ignoring the snapshot time and key order (used to skip redundant push events). */
export function sameProviderUsage(a: ProviderUsage | null | undefined, b: ProviderUsage | null | undefined): boolean {
  if (!a || !b) return a === b;
  const canonical = (u: ProviderUsage) => JSON.stringify([
    u.provider, u.providerName, u.plan ?? null, u.limited === true,
    u.overage ? [u.overage.status ?? null, u.overage.inUse === true, u.overage.resetsAt ?? null] : null,
    u.windows.map(w => [w.id, w.windowMins ?? null, w.usedPercent, w.resetsAt ?? null, w.limited === true]),
  ]);
  return canonical(a) === canonical(b);
}
