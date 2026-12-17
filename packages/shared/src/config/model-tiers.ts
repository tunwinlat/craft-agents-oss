/**
 * Model tiers: fast < balanced < best.
 *
 * Used by team workers (docs/design/team-workers.md): a worker's model must be a strictly lower
 * tier than its member's live model. Unknown tiers fail closed (never "lower", on either side).
 *
 * Two sources of tier, combined per side so that a wrong or hostile entry can never make a worker
 * look cheaper, or a member look more capable, than it is:
 *  - The model-family table below, on the normalised id.
 *  - The connection's own Best/Balanced/Fast list, read by index, ONLY for a connection marked
 *    `tierList: true`. That marker is written only by the Best/Balanced/Fast dropdown setup
 *    (ApiKeyInput). `modelSelectionMode: 'userDefined3Tier'` alone proves nothing: free-form model
 *    fields and `inferModelSelectionMode` set it for any list that differs from the provider
 *    defaults, in whatever order the user typed it. The list must also hold exactly three distinct
 *    models.
 *
 * When both know the model and disagree: as a MEMBER the lower tier counts (min), as a WORKER the
 * higher tier counts (max). So `[haiku, sonnet, opus]` can never rank Opus as fast or Haiku as best.
 * When only the (marked) list knows the model, the list decides; when only the table does, the
 * table; otherwise the tier is unknown and is refused.
 *
 * ## Family table and why
 *
 * The table is deliberately a short allowlist of families whose relative standing is stable and
 * which the repo already ranks. It was checked against `PI_PREFERRED_DEFAULTS` /
 * `PI_PREFERRED_MINI_MODELS` (llm-connections.ts) and the Pi catalog's list prices:
 *
 *   best      claude opus / fable / mythos     Opus 5.5 $4/$20, Fable 5.2 $8/$40 per M tokens; first
 *                                              entries of PI_PREFERRED_DEFAULTS.anthropic
 *             gpt-*-astra                      $8-10 in / $40-50 out; first of PI_PREFERRED_DEFAULTS.openai
 *             gemini-*-pro, gemini-4-carbon    Pro $2/$12 (3.1), Carbon $4/$20; "strongest reasoning
 *                                              model" per the google comment in PI_PREFERRED_DEFAULTS
 *             deepseek-*-pro                   the larger of the two DeepSeek models
 *   balanced  claude sonnet                    $2-3 / $10-15
 *             gpt-*-sol, gpt-*-terra           Sol $2-4 / $10-20, Terra $1-2 / $5-12 (OpenAI's
 *                                              everyday tiers; between Astra and Luna)
 *             gemini-4-hydrogen, gemini-4-neon "Google's everyday model" (PI_PREFERRED_DEFAULTS),
 *                                              $1.5-3 / $7.5-15
 *             kimi-k3                          $3/$15, ahead of kimi-k2.6 in PI_PREFERRED_DEFAULTS
 *   fast      claude haiku                     Haiku 5.5 $0.10/$0.50, Haiku 4.5 $1/$5; the
 *                                              PI_PREFERRED_MINI_MODELS pick for Anthropic
 *             *-luna                           $0.10-0.20 / $0.50-1.20; the OpenAI mini model
 *             *-mini, *-nano, *-flash,         utility models (getMiniModel looks for mini/flash)
 *             *-flash-lite, deepseek-flash
 *             kimi-k2.6                        PI_PREFERRED_MINI_MODELS for Moonshot
 *
 * Deliberately NOT in the table (unknown, so refused on either side): gemini-4-argon (priced like
 * Carbon, but undocumented), gpt-*-pro, gpt-*-cyber, `-healthcare` variants, kimi-k3.1-pro,
 * kimi-k2.7-code, `codex/auto`, and any custom-endpoint model. A user can opt such models in by
 * using a userDefined3Tier connection with a Best/Balanced/Fast list.
 *
 * A mistake here only matters in one direction: calling a model *higher* than it is would let a
 * worker run on something as capable as its member. Hence short, anchored patterns, and no
 * substring matching on vendor-less ids (Claude names must start with `claude-`).
 */
import {
  fromBedrockNativeId,
  getDefaultModelsForConnection,
  getMiniModel,
  isDeniedMiniModelId,
  type LlmConnection,
} from './llm-connections.ts';

export type ModelTier = 'fast' | 'balanced' | 'best';

export const MODEL_TIER_RANK: Record<ModelTier, number> = { fast: 1, balanced: 2, best: 3 };

export type TierConnection = Pick<LlmConnection, 'slug' | 'models' | 'modelSelectionMode' | 'providerType' | 'piAuthProvider' | 'defaultModel'> & { tierList?: boolean };

/** Which end of a disagreement counts: a member is judged by its lower tier, a worker by its higher one. */
export type TierSide = 'member' | 'worker';

const TIERS_BY_INDEX: readonly ModelTier[] = ['best', 'balanced', 'fast'];

const idOf = (m: { id: string } | string): string => (typeof m === 'string' ? m : m.id);

/**
 * Canonical form used for matching: lowercase, no `pi/` prefix, no provider path
 * (`anthropic/claude-…`), Bedrock inference profiles mapped back to the bare id, no date
 * snapshot or `-latest` suffix. Copilot's dotted versions (`claude-sonnet-5.5`) are left as they
 * are: the family patterns accept both separators.
 */
export function normalizeModelIdForTier(modelId: string): string {
  let id = modelId.trim().toLowerCase();
  if (id.startsWith('pi/')) id = id.slice(3);
  const slash = id.lastIndexOf('/');
  if (slash >= 0) id = id.slice(slash + 1);
  const bare = fromBedrockNativeId(id);
  if (bare !== id) {
    id = bare;
  } else {
    // Bedrock profiles the reverse map doesn't know: [region.]anthropic.claude-…-v1[:0]
    const m = /^(?:[a-z]{2,6}\.)?anthropic\.(claude-.+?)(?:-v\d+(?::\d+)?)?$/.exec(id);
    if (m) id = m[1]!;
  }
  return id
    .replace(/-latest$/, '')
    .replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2})$/, '');
}

/** Family table lookup on an id already passed through normalizeModelIdForTier. */
function familyTier(id: string): ModelTier | undefined {
  // Claude: claude-opus-5-5, claude-sonnet-5.5, claude-3-5-haiku, claude-fable-5-2
  const claude = /^claude-(?:[\d.]+-)*(opus|fable|mythos|sonnet|haiku)(?:-|$)/.exec(id);
  if (claude) return claude[1] === 'sonnet' ? 'balanced' : claude[1] === 'haiku' ? 'fast' : 'best';

  // OpenAI tier names: gpt-6.2-astra / -sol / -terra / -luna
  const gpt = /^gpt-[\d.]+-(astra|sol|terra|luna)$/.exec(id);
  if (gpt) return gpt[1] === 'astra' ? 'best' : gpt[1] === 'luna' ? 'fast' : 'balanced';

  // Gemini 4 tier names
  if (id === 'gemini-4-carbon') return 'best';
  if (id === 'gemini-4-hydrogen' || id === 'gemini-4-neon') return 'balanced';
  if (/^gemini-(?:[\d.]+-)?pro(?:-|$)/.test(id)) return 'best';

  if (/^deepseek-.*pro$/.test(id)) return 'best';
  if (id === 'kimi-k3') return 'balanced';
  if (id === 'kimi-k2.6') return 'fast';

  // Utility sizes, any vendor: *-mini, *-nano, *-flash, *-flash-lite, deepseek-flash
  if (/-(?:mini|nano)$/.test(id)) return 'fast';
  if (/(?:^|-)flash(?:-lite)?(?:-|$)/.test(id)) return 'fast';

  return undefined;
}

/** Tier from the connection's marked Best/Balanced/Fast list, or undefined (no marker, not three distinct entries, not listed). */
function listTier(id: string, connection: TierConnection | undefined): ModelTier | undefined {
  if (!connection || connection.modelSelectionMode !== 'userDefined3Tier' || connection.tierList !== true || !connection.models) return undefined;
  const listed = Array.from(new Set(connection.models.map(m => normalizeModelIdForTier(idOf(m))).filter(Boolean)));
  if (listed.length !== 3) return undefined;
  const index = listed.indexOf(id);
  return index >= 0 ? TIERS_BY_INDEX[index] : undefined;
}

/**
 * Tier of `modelId` as seen from `side` (default 'member', the conservative reading for a model
 * that is only displayed), or undefined when unknown. See the file comment for how the marked list
 * and the family table combine.
 */
export function resolveModelTier(modelId: string, connection?: TierConnection, side: TierSide = 'member'): ModelTier | undefined {
  if (!modelId || typeof modelId !== 'string') return undefined;
  const id = normalizeModelIdForTier(modelId);
  if (!id) return undefined;
  const family = familyTier(id);
  const list = listTier(id, connection);
  if (family && list) {
    const lower = MODEL_TIER_RANK[family] <= MODEL_TIER_RANK[list] ? family : list;
    const higher = lower === family ? list : family;
    return side === 'member' ? lower : higher;
  }
  return family ?? list;
}

export const resolveMemberTier = (modelId: string, connection?: TierConnection): ModelTier | undefined =>
  resolveModelTier(modelId, connection, 'member');

export const resolveWorkerTier = (modelId: string, connection?: TierConnection): ModelTier | undefined =>
  resolveModelTier(modelId, connection, 'worker');

/** True only when both tiers are known and worker < member. */
export function isStrictlyLowerTier(worker: ModelTier | undefined, member: ModelTier | undefined): boolean {
  if (!worker || !member) return false;
  return MODEL_TIER_RANK[worker] < MODEL_TIER_RANK[member];
}

/** Model ids on a connection: its explicit list, else the provider's defaults (like getConnectionModelIds). */
function connectionModelIds(connection: TierConnection): string[] {
  let models: Array<{ id: string } | string> = connection.models ?? [];
  if (models.length === 0) {
    try {
      models = getDefaultModelsForConnection(connection.providerType, connection.piAuthProvider);
    } catch {
      models = [];
    }
  }
  return Array.from(new Set(models.map(idOf).filter((id): id is string => typeof id === 'string' && id.length > 0)));
}

/**
 * Auto mode: a model on the member's connection with a known tier strictly below `memberTier`.
 * Prefers fast (getMiniModel's pick first, then list order), then balanced. Skips denied mini ids.
 * Undefined when none qualifies (including when the member's own tier is unknown).
 */
export function pickAutoWorkerModel(
  connection: TierConnection,
  memberTier: ModelTier | undefined,
): { model: string; tier: ModelTier } | undefined {
  if (!memberTier) return undefined;
  const ids = connectionModelIds(connection).filter(id => !isDeniedMiniModelId(id, connection.piAuthProvider));
  if (ids.length === 0) return undefined;

  const qualifies = (id: string, tier: ModelTier): boolean =>
    resolveModelTier(id, connection, 'worker') === tier && isStrictlyLowerTier(tier, memberTier);

  // 1. The connection's own utility-model choice, when it is a known fast model.
  const mini = getMiniModel({ models: ids, providerType: connection.providerType, piAuthProvider: connection.piAuthProvider });
  if (mini && ids.includes(mini) && qualifies(mini, 'fast')) return { model: mini, tier: 'fast' };

  // 2. Fast in list order, then balanced in list order.
  for (const tier of ['fast', 'balanced'] as const) {
    const hit = ids.find(id => qualifies(id, tier));
    if (hit) return { model: hit, tier };
  }
  return undefined;
}
