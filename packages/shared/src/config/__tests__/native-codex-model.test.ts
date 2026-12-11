import { describe, expect, it } from 'bun:test';
import { getDefaultModelForConnection, getNativeCodexConnectionError, isValidProviderAuthCombination, resolveMidStreamBehavior } from '../llm-connections.ts';
import { getModelContextWindow, getModelDisplayName, getModelProvider, normalizeDeprecatedModelId } from '../models.ts';
import { StoredConfigSchema } from '../validators.ts';

const native = { slug: 'native-test', name: 'Native Codex', providerType: 'codex', authType: 'none', createdAt: 1 } as const;
const config = (connection: unknown) => ({ workspaces: [], activeWorkspaceId: null, activeSessionId: null, llmConnections: [connection] });

describe('native Codex model and connection metadata', () => {
  it('registers the account-default alias and recognizes codex/ model IDs', () => {
    expect(getDefaultModelForConnection('codex')).toBe('codex/auto');
    expect(getModelProvider('codex/auto')).toBe('codex');
    expect(getModelProvider('pi/gpt-6.2-sol')).not.toBe('codex');
    expect(normalizeDeprecatedModelId('codex/auto')).toBe('codex/auto');
    expect(getModelDisplayName('codex/auto')).toBe('Codex (account default)');
    expect(getModelProvider('codex/gpt-6.2-sol')).toBe('codex');
    expect(getModelContextWindow('codex/auto')).toBe(272_000);
    expect(resolveMidStreamBehavior({ ...native, midStreamBehavior: 'steer' })).toBe('steer');
    expect(resolveMidStreamBehavior({ ...native })).toBe('steer');
  });

  it('accepts a Codex-managed sign-in but rejects generic credentials, endpoints and other model IDs', () => {
    expect(isValidProviderAuthCombination('codex', 'none')).toBe(true);
    expect(isValidProviderAuthCombination('codex', 'oauth')).toBe(false);
    expect(isValidProviderAuthCombination('codex', 'api_key')).toBe(false);
    expect(getNativeCodexConnectionError(native)).toBeUndefined();
    expect(StoredConfigSchema.safeParse(config({ ...native, defaultModel: 'codex/auto', models: ['codex/auto'] })).success).toBe(true);
    expect(StoredConfigSchema.safeParse(config({
      ...native, defaultModel: 'codex/gpt-6.2-sol',
      models: ['codex/auto', { id: 'codex/gpt-6.2-sol', name: 'GPT-6.2-Sol', shortName: 'GPT-6.2-Sol', description: '', provider: 'codex', contextWindow: 500000 }],
    })).success).toBe(true);
    for (const invalid of [
      { authType: 'api_key' }, { authType: 'oauth' }, { baseUrl: 'https://example.com' },
      { piAuthProvider: 'openai-codex' }, { customEndpoint: { api: 'openai-completions' } },
      { defaultModel: 'auto' }, { models: ['codex/auto', 'pi/gpt-6.2-sol'] },
    ]) {
      expect(StoredConfigSchema.safeParse(config({ ...native, ...invalid })).success).toBe(false);
    }
  });
});
