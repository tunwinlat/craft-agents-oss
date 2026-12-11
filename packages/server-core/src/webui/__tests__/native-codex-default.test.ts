import { expect, test } from 'bun:test'
import type { StoredConfig } from '@craft-agent/shared/config'
import { NATIVE_CODEX_CONNECTION_SLUG, prepareNativeCodexConnection } from '../native-codex-default'

function existing(): StoredConfig {
  return {
    workspaces: [], activeWorkspaceId: null, activeSessionId: null,
    llmConnections: [
      { slug: 'chatgpt-pi', name: 'ChatGPT via Pi', providerType: 'pi', authType: 'oauth', piAuthProvider: 'openai-codex', createdAt: 1 },
      { slug: 'claude', name: 'Claude', providerType: 'anthropic', authType: 'oauth', createdAt: 2 },
    ],
    defaultLlmConnection: 'chatgpt-pi',
  }
}

const settings = { connected: true, normalSessionBackendReady: true, makeDefault: true, now: 10 }

test('switches only the new-session default and keeps independent Pi and Claude connections', () => {
  const before = existing()
  const after = prepareNativeCodexConnection(before, settings)
  expect(before.defaultLlmConnection).toBe('chatgpt-pi')
  expect(after.defaultLlmConnection).toBe(NATIVE_CODEX_CONNECTION_SLUG)
  expect(after.llmConnections?.slice(0, 2)).toEqual(before.llmConnections)
  expect(after.llmConnections?.at(-1)).toMatchObject({
    slug: NATIVE_CODEX_CONNECTION_SLUG, providerType: 'codex', authType: 'none', defaultModel: 'codex/auto',
  })
  expect(prepareNativeCodexConnection(after, settings)).toEqual(after)
})

test('registers native Codex without overriding the default when not explicitly selected', () => {
  const before = existing()
  const after = prepareNativeCodexConnection(before, { ...settings, makeDefault: false })
  expect(after.llmConnections?.at(-1)?.slug).toBe(NATIVE_CODEX_CONNECTION_SLUG)
  expect(after.defaultLlmConnection).toBe('chatgpt-pi')
})

test('rejects a beta-only or signed-out runtime and never repurposes a conflicting slug', () => {
  const before = existing()
  expect(() => prepareNativeCodexConnection(before, { ...settings, normalSessionBackendReady: false })).toThrow('normal sessions')
  expect(() => prepareNativeCodexConnection(before, { ...settings, connected: false })).toThrow('signed in')
  before.llmConnections![0]!.slug = NATIVE_CODEX_CONNECTION_SLUG
  expect(() => prepareNativeCodexConnection(before, settings)).toThrow('already in use')
})
