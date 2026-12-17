/**
 * Worker model resolution + tier rule (docs/design/team-workers.md, CONTRACT.md decisions 2 and 3).
 * Pure (connections are passed in), so server, validation and settings share one answer.
 *
 * Hard rule: worker tier < member tier, strictly. Unknown tier on either side = refuse. Nothing is
 * ever substituted silently. Every `message` is plain language: it is shown to agents (tool error)
 * and to the user (settings).
 */
import type { LlmConnection } from '../config/llm-connections.ts';
import {
  isStrictlyLowerTier,
  pickAutoWorkerModel,
  resolveMemberTier,
  resolveWorkerTier,
  type ModelTier,
} from '../config/model-tiers.ts';
import { getConnectionModelIds } from './setup-info.ts';
import type { TeamWorkersConfig, WorkerTierCheck } from './types.ts';

export interface ResolveWorkerModelInput {
  config: TeamWorkersConfig;
  /** The member's live (or, for settings, configured) connection slug + model id. Model undefined → connection default. */
  member: { connection?: string; model?: string };
  connections: LlmConnection[];
  /** Workspace/app default connection slug when the member has none. */
  defaultConnection?: string;
}

const TIER_LABEL: Record<ModelTier, string> = { fast: 'fast', balanced: 'balanced', best: 'best' };

function describe(model: string, connection: string, tier?: ModelTier): string {
  return `${model} on ${connection}${tier ? ` (${TIER_LABEL[tier]} tier)` : ''}`;
}

/**
 * Resolve the worker model for this member under the team config and check the tier rule.
 * ok → `workerModel` is what the task must run on. !ok → never substitute; refuse with `message`.
 */
export function resolveWorkerModel(input: ResolveWorkerModelInput): WorkerTierCheck {
  const { config, connections } = input;

  // ---- Member side: connection → model → tier ----
  const memberConnSlug = input.member.connection || input.defaultConnection;
  const memberConn = memberConnSlug ? connections.find(c => c.slug === memberConnSlug) : undefined;
  if (!memberConn) {
    return {
      ok: false,
      reason: 'member-tier-unknown',
      message: memberConnSlug
        ? `The member's model connection "${memberConnSlug}" isn't configured, so its model tier can't be determined and no worker can be started.`
        : `The member has no model connection (and no default connection is set), so its model tier can't be determined and no worker can be started.`,
    };
  }
  const memberModelId = input.member.model || memberConn.defaultModel || getConnectionModelIds(memberConn)[0];
  if (!memberModelId) {
    return {
      ok: false,
      memberModel: { connection: memberConn.slug, model: '' },
      reason: 'member-tier-unknown',
      message: `The member's connection "${memberConn.slug}" has no model selected, so its model tier can't be determined and no worker can be started.`,
    };
  }
  const memberTier = resolveMemberTier(memberModelId, memberConn);
  const memberModel = { connection: memberConn.slug, model: memberModelId, ...(memberTier ? { tier: memberTier } : {}) };
  if (!memberTier) {
    return {
      ok: false,
      memberModel,
      reason: 'member-tier-unknown',
      message: `The member runs on ${memberModelId} (${memberConn.slug}), a model whose tier (fast, balanced or best) isn't known, so workers can't be checked to be cheaper and aren't allowed. Use a known model for this member, or define the connection's Best/Balanced/Fast models.`,
    };
  }

  // ---- Worker side ----
  if (config.model.mode === 'assigned') {
    const { connection: wSlug, model: wModelId } = config.model;
    const wConn = connections.find(c => c.slug === wSlug);
    if (!wConn || !getConnectionModelIds(wConn).includes(wModelId)) {
      return {
        ok: false,
        memberModel,
        workerModel: { connection: wSlug, model: wModelId },
        reason: 'model-unavailable',
        message: !wConn
          ? `This team's worker model (${wModelId}) uses the connection "${wSlug}", which isn't configured. Pick another worker model in the team's settings.`
          : `This team's worker model ${wModelId} isn't available on connection "${wSlug}". Pick another worker model in the team's settings.`,
      };
    }
    const workerTier = resolveWorkerTier(wModelId, wConn);
    const workerModel = { connection: wSlug, model: wModelId, ...(workerTier ? { tier: workerTier } : {}) };
    if (!workerTier) {
      return {
        ok: false,
        memberModel,
        workerModel,
        reason: 'worker-tier-unknown',
        message: `The team's worker model ${describe(wModelId, wSlug)} has an unknown tier, so it can't be shown to be cheaper than the member's ${describe(memberModelId, memberConn.slug, memberTier)}. Choose a worker model with a known tier.`,
      };
    }
    if (!isStrictlyLowerTier(workerTier, memberTier)) {
      return {
        ok: false,
        memberModel,
        workerModel,
        reason: 'not-lower',
        message: `The team's worker model ${describe(wModelId, wSlug, workerTier)} isn't in a lower tier than the member's ${describe(memberModelId, memberConn.slug, memberTier)}. Workers must run on a cheaper tier, so none can be started for this member.`,
      };
    }
    return { ok: true, memberModel, workerModel };
  }

  // auto: a model on the member's own connection, strictly below the member's tier.
  const pick = pickAutoWorkerModel(memberConn, memberTier);
  if (!pick) {
    return {
      ok: false,
      memberModel,
      reason: 'no-lower-model',
      message: memberTier === 'fast'
        ? `The member already runs on a fast-tier model (${describe(memberModelId, memberConn.slug, memberTier)}); nothing is cheaper, so workers aren't available.`
        : `No model on connection "${memberConn.slug}" is in a tier below the member's ${describe(memberModelId, memberConn.slug, memberTier)}. Add a cheaper model to the connection or assign a worker model in the team's settings.`,
    };
  }
  return {
    ok: true,
    memberModel,
    workerModel: { connection: memberConn.slug, model: pick.model, tier: pick.tier },
  };
}
