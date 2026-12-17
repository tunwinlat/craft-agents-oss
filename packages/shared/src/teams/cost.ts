/**
 * Derived cost rollup over session metas (design §13). Pure; nothing is stored.
 *
 * Each session's `costUsd` already excludes every other session, so a sum over distinct sessions is
 * exact (no double counting). Sessions with an unknown price add 0 and mark the rollup `incomplete`.
 */
export interface CostMeta {
  id: string;
  parentSessionId?: string;
  delegation?: { kind: string; worker?: { teamSlug: string; memberId: string } };
  team?: { teamSlug: string; profileId: string };
  tokenUsage?: { costUsd?: number; costUnknown?: true; totalTokens?: number };
}

export interface CostRollup {
  costUsd: number;
  workersCostUsd: number;
  tokens: number;
  sessions: number;
  /** Some session in the subtree has an unknown price. */
  incomplete: boolean;
}

/** Same order as the delegation depth limit, with slack for handover chains. */
export const MAX_ROLLUP_DEPTH = 8;

const finite = (n: unknown): number => (typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 0);

/** Root + all delegated descendants (bounded depth, cycle-safe). Only sessions with a `delegation` count as descendants. */
export function rollupCost(metas: readonly CostMeta[], rootSessionId: string): CostRollup {
  const total: CostRollup = { costUsd: 0, workersCostUsd: 0, tokens: 0, sessions: 0, incomplete: false };
  const byId = new Map<string, CostMeta>();
  const children = new Map<string, CostMeta[]>();
  for (const m of metas) {
    if (byId.has(m.id)) continue; // a duplicated meta is counted once
    byId.set(m.id, m);
    if (m.parentSessionId && m.delegation) {
      const list = children.get(m.parentSessionId);
      if (list) list.push(m);
      else children.set(m.parentSessionId, [m]);
    }
  }
  const root = byId.get(rootSessionId);
  if (!root) return total;

  const seen = new Set<string>();
  const walk = (meta: CostMeta, depth: number): void => {
    if (seen.has(meta.id)) return;
    seen.add(meta.id);
    const usage = meta.tokenUsage;
    const cost = finite(usage?.costUsd);
    total.costUsd += cost;
    if (meta.delegation?.kind === 'worker') total.workersCostUsd += cost;
    total.tokens += finite(usage?.totalTokens);
    total.sessions += 1;
    if (usage?.costUnknown) total.incomplete = true;
    const kids = children.get(meta.id) ?? [];
    if (depth >= MAX_ROLLUP_DEPTH) {
      if (kids.length > 0) total.incomplete = true; // deeper sessions exist but are not counted
      return;
    }
    for (const child of kids) walk(child, depth + 1);
  };
  walk(root, 0);
  return total;
}
