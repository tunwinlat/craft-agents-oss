import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import * as config from '@craft-agent/shared/config'
import type { LlmConnection } from '@craft-agent/shared/config'
import type { HandlerFn, RequestContext, RpcServer } from '@craft-agent/server-core/transport'
import type { HandlerDeps } from '../handler-deps'
import { parseMediaApi, registerLlmConnectionsHandlers } from './llm-connections'

// #31: SET_MEDIA / SAVE / DISCOVER_MEDIA validate `mediaApi` (schema, unknown keys, and path
// overrides that would receive the API key) instead of storing whatever the client sends.

const CONN = {
  slug: 'venice', name: 'Venice', providerType: 'pi_compat', authType: 'api_key', baseUrl: 'https://api.venice.ai/api/v1', createdAt: 1,
} as unknown as LlmConnection
const ctx: RequestContext = { clientId: 'client-1', workspaceId: 'ws-1', webContentsId: 1 }

const spies: Array<{ mockRestore(): void }> = []
let updates: Array<[string, Partial<LlmConnection>]>

function harness() {
  const handlers = new Map<string, HandlerFn>()
  const server: RpcServer = {
    handle(channel, handler) { handlers.set(channel, handler) },
    push() {},
    async invokeClient() { return undefined },
    hasClientCapability() { return false },
    findClientsWithCapability() { return [] },
  }
  const quiet = { info() {}, warn() {}, error() {}, debug() {} }
  const sessionManager = { refreshConnectionRuntime: async () => {}, reinitializeAuth: async () => {} }
  registerLlmConnectionsHandlers(server, { sessionManager, oauthFlowStore: {}, platform: { logger: quiet } } as unknown as HandlerDeps)
  return (channel: string, ...args: unknown[]) => handlers.get(channel)!(ctx, ...args) as Promise<{ success: boolean; error?: string }>
}

beforeEach(() => {
  updates = []
  spies.push(spyOn(config, 'getLlmConnection').mockImplementation(slug => (slug === CONN.slug ? CONN : null)))
  spies.push(spyOn(config, 'updateLlmConnection').mockImplementation((slug, patch) => { updates.push([slug, patch]); return true }))
  spies.push(spyOn(config, 'addLlmConnection').mockImplementation(() => { throw new Error('SAVE must reject before storing') }))
})

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore()
})

describe('parseMediaApi', () => {
  const base = 'https://api.venice.ai/api/v1'

  it('accepts valid settings and same-origin or relative overrides', () => {
    expect(parseMediaApi(undefined, base)).toEqual({})
    expect(parseMediaApi({ style: 'venice' }, base)).toEqual({ mediaApi: { style: 'venice' } })
    expect(parseMediaApi({ style: 'openai', paths: { imageEdit: '/image/edit-image', videoCreate: 'https://api.venice.ai/v2/video' } }, base).error).toBeUndefined()
    expect(parseMediaApi({ style: 'openai', paths: { imageGeneration: 'http://localhost:8080/gen' } }, 'http://localhost:8080/v1').error).toBeUndefined()
  })

  it('rejects unknown styles, unknown keys and non-string paths', () => {
    expect(parseMediaApi({ style: 'foo' }, base).error).toContain('mediaApi.style')
    expect(parseMediaApi({}, base).error).toContain('mediaApi.style')
    expect(parseMediaApi({ style: 'venice', extra: 1 }, base).error).toContain('Invalid media API settings')
    expect(parseMediaApi({ style: 'venice', paths: { other: '/x' } }, base).error).toContain('Invalid media API settings')
    expect(parseMediaApi({ style: 'venice', paths: { imageEdit: 42 } }, base).error).toContain('mediaApi.paths.imageEdit')
    expect(parseMediaApi('venice', base).error).toContain('Invalid media API settings')
  })

  it('rejects overrides that could send the key elsewhere', () => {
    for (const path of ['https://evil.example/gen', 'http://api.venice.ai/api/v1/gen', '//evil.example/gen', '/gen\\x', '/u@evil/gen', 'https://api.venice.ai:444/gen']) {
      expect([path, parseMediaApi({ style: 'venice', paths: { imageGeneration: path } }, base).error]).toEqual([path, expect.stringContaining('media API path for imageGeneration')])
    }
  })
})

describe('RPC handlers', () => {
  it('SET_MEDIA rejects an invalid mediaApi and stores nothing', async () => {
    const call = harness()
    expect(await call(RPC_CHANNELS.llmConnections.SET_MEDIA, 'venice', { mediaApi: { style: 'foo' } }))
      .toEqual({ success: false, error: expect.stringContaining('mediaApi.style') })
    expect(await call(RPC_CHANNELS.llmConnections.SET_MEDIA, 'venice', { mediaApi: { style: 'venice', paths: { imageGeneration: 'https://evil.example/x' } } }))
      .toEqual({ success: false, error: expect.stringContaining('media API path') })
    expect(await call(RPC_CHANNELS.llmConnections.SET_MEDIA, 'venice', null)).toEqual({ success: false, error: 'Invalid media settings' })
    expect(updates).toEqual([])
  })

  it('SET_MEDIA stores the parsed settings when valid', async () => {
    const call = harness()
    expect(await call(RPC_CHANNELS.llmConnections.SET_MEDIA, 'venice', {
      mediaModels: [{ id: 'flux', role: 'image' }], mediaApi: { style: 'venice', paths: { imageEdit: '/image/edit-image' } },
    })).toEqual({ success: true })
    expect(updates).toEqual([['venice', { mediaModels: [{ id: 'flux', role: 'image' }], mediaApi: { style: 'venice', paths: { imageEdit: '/image/edit-image' } } }]])
    // Clearing still works.
    expect(await call(RPC_CHANNELS.llmConnections.SET_MEDIA, 'venice', { mediaModels: [] })).toEqual({ success: true })
    expect(updates[1]).toEqual(['venice', { mediaModels: undefined, mediaApi: undefined }])
  })

  it('SAVE rejects an invalid mediaApi before storing', async () => {
    const call = harness()
    expect(await call(RPC_CHANNELS.llmConnections.SAVE, { ...CONN, slug: 'new-conn', mediaApi: { style: 'foo' } }))
      .toEqual({ success: false, error: expect.stringContaining('mediaApi.style') })
    expect(await call(RPC_CHANNELS.llmConnections.SAVE, { ...CONN, mediaApi: { style: 'openai', paths: { videoCreate: 'http://evil.example/v' } } }))
      .toEqual({ success: false, error: expect.stringContaining('media API path') })
    expect(updates).toEqual([])
  })

  it('SAVE passes an unchanged stored mediaApi through (rename/vision toggle resend the whole connection)', async () => {
    const legacy = { ...CONN, slug: 'legacy', mediaApi: { style: 'venice', paths: { imageGeneration: 'https://other.example/gen' } } } as LlmConnection
    spies.push(spyOn(config, 'getLlmConnection').mockImplementation(slug => (slug === legacy.slug ? legacy : null)))
    spies.push(spyOn(config, 'getDefaultLlmConnection').mockReturnValue('venice'))
    const call = harness()
    expect(await call(RPC_CHANNELS.llmConnections.SAVE, { ...legacy, name: 'Renamed' })).toEqual({ success: true })
    expect(updates[0]?.[1]).toMatchObject({ name: 'Renamed' })
    // Changing it is validated.
    expect(await call(RPC_CHANNELS.llmConnections.SAVE, { ...legacy, mediaApi: { style: 'venice', paths: { imageGeneration: 'https://evil.example/gen' } } }))
      .toEqual({ success: false, error: expect.stringContaining('media API path') })
  })

  it('DISCOVER_MEDIA rejects an invalid mediaApi before using the key', async () => {
    const call = harness()
    expect(await call(RPC_CHANNELS.llmConnections.DISCOVER_MEDIA, 'venice', { style: 'foo' }))
      .toEqual({ success: false, error: expect.stringContaining('mediaApi.style') })
  })
})
