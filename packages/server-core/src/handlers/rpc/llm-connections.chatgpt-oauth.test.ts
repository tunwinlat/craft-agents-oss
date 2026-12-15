import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import * as auth from '@craft-agent/shared/auth'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import type { HandlerFn, RequestContext, RpcServer } from '@craft-agent/server-core/transport'
import type { HandlerDeps } from '../handler-deps'
import { registerLlmConnectionsHandlers } from './llm-connections'

// ChatGPT sign-in (#67): a flow's code is exchanged at most once. The flow is dropped before
// the async token exchange, so a replayed completion with the same state is refused.
const ctx: RequestContext = { clientId: 'client-1', workspaceId: 'ws-1', webContentsId: 1 }
const spies: Array<{ mockRestore(): void }> = []

afterEach(() => {
  while (spies.length) spies.pop()!.mockRestore()
})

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
  registerLlmConnectionsHandlers(server, { sessionManager: {}, oauthFlowStore: {}, platform: { logger: quiet } } as unknown as HandlerDeps)
  return (channel: string, ...args: unknown[]) => handlers.get(channel)!(ctx, ...args)
}

function harnessWithClient() {
  const handlers = new Map<string, HandlerFn>()
  const server: RpcServer = {
    handle(channel, handler) { handlers.set(channel, handler) },
    push() {},
    async invokeClient() { return undefined },
    hasClientCapability() { return false },
    findClientsWithCapability() { return [] },
  }
  const quiet = { info() {}, warn() {}, error() {}, debug() {} }
  registerLlmConnectionsHandlers(server, { sessionManager: {}, oauthFlowStore: {}, platform: { logger: quiet } } as unknown as HandlerDeps)
  return (clientId: string, channel: string, ...args: unknown[]) => handlers.get(channel)!({ ...ctx, clientId }, ...args)
}

describe('chatgpt:completeOAuth single use', () => {
  it('refuses a second completion with the same state while the first exchange runs', async () => {
    let exchanges = 0
    let fail!: (err: Error) => void
    spies.push(spyOn(auth, 'exchangeChatGptTokens').mockImplementation(() => {
      exchanges++
      // A second exchange would be the bug: fail it at once so the test can't hang
      if (exchanges > 1) return Promise.reject(new Error('second exchange'))
      return new Promise((_, reject) => { fail = reject })
    }))
    const call = harness()

    const { state, flowId } = await call(RPC_CHANNELS.chatgpt.START_OAUTH, 'chatgpt') as { state: string; flowId: string }
    const first = call(RPC_CHANNELS.chatgpt.COMPLETE_OAUTH, { flowId, code: 'code-1', state })
    await Promise.resolve()
    await expect(call(RPC_CHANNELS.chatgpt.COMPLETE_OAUTH, { flowId, code: 'code-2', state }))
      .rejects.toThrow('Unknown or expired ChatGPT OAuth flow')

    // End the first exchange without storing anything
    await new Promise((r) => setTimeout(r, 0))
    fail(new Error('exchange refused'))
    expect(await first).toEqual({ success: false, error: 'exchange refused' })
    expect(exchanges).toBe(1)

    // And the state stays unusable afterwards
    await expect(call(RPC_CHANNELS.chatgpt.COMPLETE_OAUTH, { flowId, code: 'code-3', state }))
      .rejects.toThrow('Unknown or expired ChatGPT OAuth flow')
  })

  it("a completion from another client is refused and doesn't use up the owner's flow", async () => {
    let exchanges = 0
    spies.push(spyOn(auth, 'exchangeChatGptTokens').mockImplementation(async () => {
      exchanges++
      throw new Error('stop before storing')
    }))
    const call = harnessWithClient()
    const { state, flowId } = await call('client-1', RPC_CHANNELS.chatgpt.START_OAUTH, 'chatgpt') as { state: string; flowId: string }

    await expect(call('client-2', RPC_CHANNELS.chatgpt.COMPLETE_OAUTH, { flowId, code: 'x', state }))
      .rejects.toThrow('owned by different client')
    expect(exchanges).toBe(0)

    expect(await call('client-1', RPC_CHANNELS.chatgpt.COMPLETE_OAUTH, { flowId, code: 'real', state }))
      .toEqual({ success: false, error: 'stop before storing' })
    expect(exchanges).toBe(1)
  })
})
