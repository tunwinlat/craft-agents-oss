/**
 * Derived cost rollup over session metas (design §13). CONTRACT STUB.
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

/** Root + all delegated descendants (bounded depth, cycle-safe). */
export function rollupCost(_metas: readonly CostMeta[], _rootSessionId: string): CostRollup {
  throw new Error('not implemented');
}
