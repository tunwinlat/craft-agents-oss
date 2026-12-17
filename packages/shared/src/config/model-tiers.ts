/**
 * Model tiers: fast < balanced < best. CONTRACT STUB — implemented by the shared-layer owner.
 *
 * Used by team workers (docs/design/team-workers.md): a worker's model must be a strictly lower
 * tier than its member's live model. Unknown tiers fail closed (never "lower").
 *
 * Resolution order (first hit wins):
 *  1. A connection with modelSelectionMode 'userDefined3Tier': its Best/Balanced/Fast list by index.
 *  2. The model-family table on the normalised id (pi/ prefix, Bedrock profiles, Copilot dotted
 *     versions, date snapshots), e.g. opus/fable → best, sonnet → balanced, haiku/luna/flash/mini → fast.
 *  3. Otherwise undefined (unknown).
 */
import type { LlmConnection } from './llm-connections.ts';

export type ModelTier = 'fast' | 'balanced' | 'best';

export const MODEL_TIER_RANK: Record<ModelTier, number> = { fast: 1, balanced: 2, best: 3 };

export type TierConnection = Pick<LlmConnection, 'slug' | 'models' | 'modelSelectionMode' | 'providerType' | 'piAuthProvider' | 'defaultModel'>;

/** Tier of `modelId` (optionally in the context of its connection), or undefined when unknown. */
export function resolveModelTier(_modelId: string, _connection?: TierConnection): ModelTier | undefined {
  throw new Error('not implemented');
}

/** True only when both tiers are known and worker < member. */
export function isStrictlyLowerTier(_worker: ModelTier | undefined, _member: ModelTier | undefined): boolean {
  throw new Error('not implemented');
}

/**
 * Auto mode: a model on the member's connection with a known tier strictly below `memberTier`.
 * Prefers fast (getMiniModel's pick first, then list order), then balanced. Skips denied mini ids.
 * Undefined when none qualifies.
 */
export function pickAutoWorkerModel(
  _connection: TierConnection,
  _memberTier: ModelTier | undefined,
): { model: string; tier: ModelTier } | undefined {
  throw new Error('not implemented');
}
