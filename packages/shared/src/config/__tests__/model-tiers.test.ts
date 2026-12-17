import { describe, expect, it } from 'bun:test';
import type { LlmConnection } from '../llm-connections.ts';
import {
  isStrictlyLowerTier,
  normalizeModelIdForTier,
  pickAutoWorkerModel,
  resolveModelTier,
  type ModelTier,
  type TierConnection,
} from '../model-tiers.ts';
import { resolveWorkerModel } from '../../teams/workers-tier.ts';
import { WORKERS_DEFAULTS } from '../../teams/workers-storage.ts';
import type { TeamWorkersConfig } from '../../teams/types.ts';

const conn = (over: Partial<LlmConnection> & { slug: string }): LlmConnection => ({
  name: over.slug,
  providerType: 'anthropic',
  authType: 'api_key',
  createdAt: 0,
  ...over,
} as LlmConnection);

const anthropic = conn({
  slug: 'claude',
  providerType: 'anthropic',
  models: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'],
  defaultModel: 'claude-opus-5-5',
});

describe('resolveModelTier: family table', () => {
  const cases: Array<[string, ModelTier | undefined]> = [
    // best
    ['claude-opus-5-5', 'best'],
    ['claude-fable-5-2', 'best'],
    ['claude-mythos-1', 'best'],
    ['claude-opus-4-1-20250805', 'best'],
    ['gpt-6.2-astra', 'best'],
    ['gemini-3.1-pro-preview', 'best'],
    ['gemini-pro-latest', 'best'],
    ['gemini-4-carbon', 'best'],
    ['deepseek-v4-pro', 'best'],
    // balanced
    ['claude-sonnet-5-5', 'balanced'],
    ['claude-sonnet-4-5-20250929', 'balanced'],
    ['gpt-6.2-sol', 'balanced'],
    ['gpt-6.1-terra', 'balanced'],
    ['gemini-4-hydrogen', 'balanced'],
    ['gemini-4-neon', 'balanced'],
    ['kimi-k3', 'balanced'],
    // fast
    ['claude-haiku-5-5', 'fast'],
    ['claude-haiku-4-5-20251001', 'fast'],
    ['claude-3-5-haiku-20241022', 'fast'],
    ['gpt-6-luna', 'fast'],
    ['gpt-5.4-mini', 'fast'],
    ['gpt-5-nano', 'fast'],
    ['gemini-3.8-flash', 'fast'],
    ['gemini-3.5-flash-lite', 'fast'],
    ['gemini-flash-latest', 'fast'],
    ['deepseek-flash', 'fast'],
    ['kimi-k2.6', 'fast'],
    // unknown: fails closed
    ['codex/auto', undefined],
    ['gemini-4-argon', undefined],
    ['gpt-6-cyber', undefined],
    ['gpt-5-pro', undefined],
    ['gpt-6.2-sol-healthcare', undefined],
    ['kimi-k3.1-pro', undefined],
    ['llama3:70b', undefined],
    ['my-custom-model', undefined],
    ['', undefined],
  ];
  for (const [id, tier] of cases) {
    it(`${id || '(empty)'} → ${tier ?? 'unknown'}`, () => {
      expect(resolveModelTier(id)).toBe(tier);
    });
  }

  it('does not treat a vendor-less name containing a family word as that family', () => {
    expect(resolveModelTier('my-sonnet-clone')).toBeUndefined();
    expect(resolveModelTier('opus-like')).toBeUndefined();
    expect(resolveModelTier('haiku')).toBeUndefined();
  });

  it('handles the pi/ prefix and provider paths', () => {
    expect(resolveModelTier('pi/claude-opus-5-5')).toBe('best');
    expect(resolveModelTier('pi/gpt-6-luna')).toBe('fast');
    expect(resolveModelTier('anthropic/claude-sonnet-5-5')).toBe('balanced');
  });

  it('handles Bedrock inference profiles (known and unknown versions)', () => {
    expect(resolveModelTier('us.anthropic.claude-sonnet-4-6')).toBe('balanced');
    expect(resolveModelTier('global.anthropic.claude-haiku-5-5')).toBe('fast');
    expect(resolveModelTier('eu.anthropic.claude-opus-5-5')).toBe('best');
    expect(resolveModelTier('anthropic.claude-opus-9-9-v1:0')).toBe('best');
    expect(resolveModelTier('au.anthropic.claude-haiku-9-v2:0')).toBe('fast');
  });

  it('handles Copilot dotted versions', () => {
    expect(resolveModelTier('claude-sonnet-5.5')).toBe('balanced');
    expect(resolveModelTier('claude-haiku-5.5')).toBe('fast');
    expect(resolveModelTier('claude-opus-5.5')).toBe('best');
    expect(resolveModelTier('claude-fable-5.2')).toBe('best');
  });

  it('strips date snapshots and -latest before matching', () => {
    expect(normalizeModelIdForTier('gpt-6-luna-2026-01-15')).toBe('gpt-6-luna');
    expect(resolveModelTier('gpt-6-luna-2026-01-15')).toBe('fast');
    expect(resolveModelTier('kimi-k3-20260301')).toBe('balanced');
  });
});

describe('resolveModelTier: Best/Balanced/Fast list (tierList marker)', () => {
  const marked = (models: Array<string | { id: string }>, over: Record<string, unknown> = {}) =>
    conn({ slug: 'custom', providerType: 'pi_compat', modelSelectionMode: 'userDefined3Tier', tierList: true, models, ...over } as any);
  const custom = marked(['big-model', 'mid-model', 'small-model']);

  it('reads a marked list as [Best, Balanced, Fast] for models the family table does not know', () => {
    expect(resolveModelTier('big-model', custom)).toBe('best');
    expect(resolveModelTier('mid-model', custom)).toBe('balanced');
    expect(resolveModelTier('small-model', custom)).toBe('fast');
  });

  it('without the marker the list is ignored: unknown models stay unknown', () => {
    const unmarked = conn({ slug: 'u', providerType: 'pi_compat', modelSelectionMode: 'userDefined3Tier', models: ['big-model', 'mid-model', 'small-model'] } as any);
    for (const id of ['big-model', 'mid-model', 'small-model']) expect(resolveModelTier(id, unmarked)).toBeUndefined();
    const notThreeTier = conn({ slug: 'n', providerType: 'pi_compat', tierList: true, models: ['big-model', 'mid-model', 'small-model'] } as any);
    expect(resolveModelTier('big-model', notThreeTier)).toBeUndefined();
    const synced = marked(['x-1', 'x-2', 'x-3'], { modelSelectionMode: 'automaticallySyncedFromProvider' });
    expect(resolveModelTier('x-1', synced)).toBeUndefined();
  });

  it('accepts { id } entries and pi/ forms', () => {
    const c = marked([{ id: 'pi/a-1' }, 'pi/b-2', { id: 'c-3' }]);
    expect(resolveModelTier('a-1', c)).toBe('best');
    expect(resolveModelTier('pi/c-3', c)).toBe('fast');
  });

  it('a list that is not exactly three distinct models is not read by index', () => {
    for (const models of [['m-a', 'm-b'], ['m-a', 'm-b', 'm-c', 'm-d'], ['m-a', 'm-a', 'm-b']]) {
      expect(resolveModelTier('m-a', marked(models))).toBeUndefined();
    }
  });

  it('a model outside the list falls back to the table, then unknown', () => {
    expect(resolveModelTier('claude-haiku-5-5', custom)).toBe('fast');
    expect(resolveModelTier('other-model', custom)).toBeUndefined();
  });

  describe('a list never ranks a known model below (worker) or above (member) its family tier', () => {
    const reversed = marked(['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5']);
    it('worker side takes the higher tier of list and table', () => {
      expect(resolveModelTier('claude-opus-5-5', reversed, 'worker')).toBe('best'); // list says fast
      expect(resolveModelTier('claude-haiku-5-5', reversed, 'worker')).toBe('best'); // list says best
      expect(resolveModelTier('claude-sonnet-5-5', reversed, 'worker')).toBe('balanced');
    });
    it('member side takes the lower tier of list and table', () => {
      expect(resolveModelTier('claude-opus-5-5', reversed, 'member')).toBe('fast');
      expect(resolveModelTier('claude-haiku-5-5', reversed, 'member')).toBe('fast');
      expect(resolveModelTier('claude-sonnet-5-5', reversed, 'member')).toBe('balanced');
    });
    it('so no pair is ever "lower" through the list alone', () => {
      for (const w of reversed.models as string[]) for (const m of reversed.models as string[]) {
        const wt = resolveModelTier(w, reversed, 'worker');
        const mt = resolveModelTier(m, reversed, 'member');
        // the table alone is the bound: list can only make the answer more conservative
        const table = (id: string) => resolveModelTier(id);
        if (isStrictlyLowerTier(wt, mt)) expect(isStrictlyLowerTier(table(w), table(m))).toBe(true);
      }
    });
    it('default side is the member (conservative) reading', () => {
      expect(resolveModelTier('claude-opus-5-5', reversed)).toBe('fast');
    });
  });
});

describe('isStrictlyLowerTier', () => {
  it('is true only for known tiers with worker < member', () => {
    expect(isStrictlyLowerTier('fast', 'balanced')).toBe(true);
    expect(isStrictlyLowerTier('fast', 'best')).toBe(true);
    expect(isStrictlyLowerTier('balanced', 'best')).toBe(true);
    expect(isStrictlyLowerTier('best', 'best')).toBe(false);
    expect(isStrictlyLowerTier('balanced', 'balanced')).toBe(false);
    expect(isStrictlyLowerTier('best', 'fast')).toBe(false);
    expect(isStrictlyLowerTier(undefined, 'best')).toBe(false);
    expect(isStrictlyLowerTier('fast', undefined)).toBe(false);
    expect(isStrictlyLowerTier(undefined, undefined)).toBe(false);
  });
});

describe('pickAutoWorkerModel', () => {
  it('prefers fast, using the connection mini model first', () => {
    expect(pickAutoWorkerModel(anthropic, 'best')).toEqual({ model: 'claude-haiku-5-5', tier: 'fast' });
    expect(pickAutoWorkerModel(anthropic, 'balanced')).toEqual({ model: 'claude-haiku-5-5', tier: 'fast' });
  });

  it('refuses a fast member and an unknown member tier', () => {
    expect(pickAutoWorkerModel(anthropic, 'fast')).toBeUndefined();
    expect(pickAutoWorkerModel(anthropic, undefined)).toBeUndefined();
  });

  it('falls back to balanced when there is no fast model', () => {
    const c = conn({ slug: 'nofast', models: ['claude-opus-5-5', 'claude-sonnet-5-5'] });
    expect(pickAutoWorkerModel(c, 'best')).toEqual({ model: 'claude-sonnet-5-5', tier: 'balanced' });
    expect(pickAutoWorkerModel(c, 'balanced')).toBeUndefined();
  });

  it('never picks a model of unknown tier', () => {
    const c = conn({ slug: 'mixed', models: ['my-local-model', 'claude-opus-5-5'] });
    expect(pickAutoWorkerModel(c, 'best')).toBeUndefined();
  });

  it('skips denied mini models', () => {
    const c = conn({
      slug: 'codex-acct',
      providerType: 'pi',
      piAuthProvider: 'openai-codex',
      models: ['gpt-6.2-astra', 'gpt-5.1-codex-mini', 'gpt-6-luna'],
    });
    expect(pickAutoWorkerModel(c, 'best')).toEqual({ model: 'gpt-6-luna', tier: 'fast' });
  });

  it('uses a marked connection 3-tier list', () => {
    const c = conn({ slug: 'c3', modelSelectionMode: 'userDefined3Tier', tierList: true, models: ['big-model', 'mid-model', 'small-model'] } as any);
    expect(pickAutoWorkerModel(c, 'best')).toEqual({ model: 'small-model', tier: 'fast' });
    expect(pickAutoWorkerModel(c, 'balanced')).toEqual({ model: 'small-model', tier: 'fast' });
  });

  it('falls back to the provider defaults when the connection has no explicit list', () => {
    const c = conn({ slug: 'defaults', providerType: 'anthropic' });
    const pick = pickAutoWorkerModel(c, 'best');
    expect(pick).toBeDefined();
    expect(['fast', 'balanced']).toContain(pick!.tier);
  });

  it('is typed for a TierConnection subset', () => {
    const tc: TierConnection = anthropic;
    expect(pickAutoWorkerModel(tc, 'best')?.tier).toBe('fast');
  });
});

describe('resolveWorkerModel', () => {
  const auto: TeamWorkersConfig = { ...WORKERS_DEFAULTS, enabled: true };
  const assigned = (connection: string, model: string): TeamWorkersConfig => ({ ...auto, model: { mode: 'assigned', connection, model } });
  const connections = [anthropic];

  it('member Opus 5.5 + assigned Haiku 5.5 → ok', () => {
    const r = resolveWorkerModel({ config: assigned('claude', 'claude-haiku-5-5'), member: { connection: 'claude', model: 'claude-opus-5-5' }, connections });
    expect(r.ok).toBe(true);
    expect(r.workerModel).toEqual({ connection: 'claude', model: 'claude-haiku-5-5', tier: 'fast' });
    expect(r.memberModel?.tier).toBe('best');
  });

  it('member Sonnet + assigned Sonnet → refused (same tier)', () => {
    const r = resolveWorkerModel({ config: assigned('claude', 'claude-sonnet-5-5'), member: { connection: 'claude', model: 'claude-sonnet-5-5' }, connections });
    expect(r).toMatchObject({ ok: false, reason: 'not-lower' });
    expect(r.message).toContain('lower tier');
  });

  it('member Sonnet + assigned Opus → refused', () => {
    const r = resolveWorkerModel({ config: assigned('claude', 'claude-opus-5-5'), member: { connection: 'claude', model: 'claude-sonnet-5-5' }, connections });
    expect(r).toMatchObject({ ok: false, reason: 'not-lower' });
  });

  it('member Haiku + auto → refused (nothing below fast)', () => {
    const r = resolveWorkerModel({ config: auto, member: { connection: 'claude', model: 'claude-haiku-5-5' }, connections });
    expect(r).toMatchObject({ ok: false, reason: 'no-lower-model' });
    expect(r.message).toContain('fast-tier');
  });

  it('auto picks fast on the member connection, and balanced for an Opus member without a fast model', () => {
    expect(resolveWorkerModel({ config: auto, member: { connection: 'claude', model: 'claude-opus-5-5' }, connections }).workerModel)
      .toEqual({ connection: 'claude', model: 'claude-haiku-5-5', tier: 'fast' });
    const noFast = conn({ slug: 'nf', models: ['claude-opus-5-5', 'claude-sonnet-5-5'] });
    expect(resolveWorkerModel({ config: auto, member: { connection: 'nf', model: 'claude-opus-5-5' }, connections: [noFast] }).workerModel)
      .toEqual({ connection: 'nf', model: 'claude-sonnet-5-5', tier: 'balanced' });
  });

  it('member on an unknown custom model → member-tier-unknown, in both modes', () => {
    const local = conn({ slug: 'local', providerType: 'pi_compat', models: ['my-local-model', 'claude-haiku-5-5'] } as any);
    for (const config of [auto, assigned('claude', 'claude-haiku-5-5')]) {
      const r = resolveWorkerModel({ config, member: { connection: 'local', model: 'my-local-model' }, connections: [local, anthropic] });
      expect(r).toMatchObject({ ok: false, reason: 'member-tier-unknown' });
      expect(r.message).toContain('my-local-model');
    }
  });

  it('assigned worker model of unknown tier → worker-tier-unknown', () => {
    const local = conn({ slug: 'local', providerType: 'pi_compat', models: ['my-local-model'] } as any);
    const r = resolveWorkerModel({ config: assigned('local', 'my-local-model'), member: { connection: 'claude', model: 'claude-opus-5-5' }, connections: [anthropic, local] });
    expect(r).toMatchObject({ ok: false, reason: 'worker-tier-unknown' });
  });

  it('assigned pair that is not configured → model-unavailable', () => {
    const missingConn = resolveWorkerModel({ config: assigned('gone', 'claude-haiku-5-5'), member: { connection: 'claude', model: 'claude-opus-5-5' }, connections });
    expect(missingConn).toMatchObject({ ok: false, reason: 'model-unavailable' });
    expect(missingConn.message).toContain('gone');
    const missingModel = resolveWorkerModel({ config: assigned('claude', 'claude-haiku-4-5'), member: { connection: 'claude', model: 'claude-opus-5-5' }, connections });
    expect(missingModel).toMatchObject({ ok: false, reason: 'model-unavailable' });
  });

  it('model undefined → connection default; connection undefined → defaultConnection', () => {
    const r = resolveWorkerModel({ config: auto, member: {}, connections, defaultConnection: 'claude' });
    expect(r.ok).toBe(true);
    expect(r.memberModel).toEqual({ connection: 'claude', model: 'claude-opus-5-5', tier: 'best' });
  });

  it('no resolvable member connection → member-tier-unknown', () => {
    expect(resolveWorkerModel({ config: auto, member: {}, connections })).toMatchObject({ ok: false, reason: 'member-tier-unknown' });
    expect(resolveWorkerModel({ config: auto, member: { connection: 'nope', model: 'x' }, connections })).toMatchObject({ ok: false, reason: 'member-tier-unknown' });
  });

  it('works with a marked 3-tier connection (custom models opt in), and refuses an unmarked one', () => {
    const unmarked = conn({ slug: 'c3', providerType: 'pi_compat', modelSelectionMode: 'userDefined3Tier', models: ['big-model', 'mid-model', 'small-model'] } as any);
    expect(resolveWorkerModel({ config: auto, member: { connection: 'c3', model: 'big-model' }, connections: [unmarked] }))
      .toMatchObject({ ok: false, reason: 'member-tier-unknown' });
    const c = conn({ slug: 'c3', providerType: 'pi_compat', modelSelectionMode: 'userDefined3Tier', tierList: true, models: ['big-model', 'mid-model', 'small-model'] } as any);
    const r = resolveWorkerModel({ config: auto, member: { connection: 'c3', model: 'big-model' }, connections: [c] });
    expect(r.ok).toBe(true);
    expect(r.workerModel).toEqual({ connection: 'c3', model: 'small-model', tier: 'fast' });
  });

  it('a Bedrock member resolves on its own connection', () => {
    const b = conn({ slug: 'bedrock', providerType: 'pi', piAuthProvider: 'amazon-bedrock', models: ['us.anthropic.claude-opus-4-8', 'us.anthropic.claude-haiku-5-5'] } as any);
    const r = resolveWorkerModel({ config: auto, member: { connection: 'bedrock', model: 'us.anthropic.claude-opus-4-8' }, connections: [b] });
    expect(r.ok).toBe(true);
    expect(r.workerModel?.model).toBe('us.anthropic.claude-haiku-5-5');
  });
});
