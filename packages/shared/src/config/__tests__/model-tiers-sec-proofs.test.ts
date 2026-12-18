import { describe, expect, it } from 'bun:test';
import type { LlmConnection } from '../llm-connections.ts';
import { resolveModelTier } from '../model-tiers.ts';
import { resolveWorkerModel } from '../../teams/workers-tier.ts';
import { WORKERS_DEFAULTS } from '../../teams/workers-storage.ts';

// Security review proof for the tier rule (worker tier < member tier, strictly). FAILS while the gap is open.
//
// A connection is marked `userDefined3Tier` not only by the Best/Balanced/Fast dropdowns but also by a
// free-form model list (ApiKeyInput's comma-separated "models" field on Pi API-key and custom
// endpoints) and by inferModelSelectionMode for any Pi connection whose list differs from the provider
// defaults. Such a list is in the order the user typed it (its first entry becomes the default
// model), not Best/Balanced/Fast. resolveModelTier still reads any 3-entry list by index, ahead of
// the family table, so an ordinary list can rank Opus as "fast".

const freeFormList = {
  slug: 'pi-anthropic',
  name: 'pi-anthropic',
  providerType: 'pi',
  piAuthProvider: 'anthropic',
  authType: 'api_key',
  createdAt: 0,
  // The cheap model first so it is the default, as the comma-separated field encourages
  models: ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5'],
  defaultModel: 'claude-haiku-5-5',
  modelSelectionMode: 'userDefined3Tier',
} as unknown as LlmConnection;

describe('tier rule: a userDefined3Tier list never ranks a model below its known family tier', () => {
  it('Opus is never "fast" and Haiku never "best"', () => {
    expect(resolveModelTier('claude-opus-5-5', freeFormList)).not.toBe('fast');
    expect(resolveModelTier('claude-haiku-5-5', freeFormList)).not.toBe('best');
  });

  it('a member on Haiku never gets an Opus worker (Auto)', () => {
    const check = resolveWorkerModel({
      config: { ...WORKERS_DEFAULTS, enabled: true, model: { mode: 'auto' } },
      member: { connection: 'pi-anthropic', model: 'claude-haiku-5-5' },
      connections: [freeFormList],
    });
    expect(check.ok && check.workerModel?.model === 'claude-opus-5-5').toBe(false);
  });
});
