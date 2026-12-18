import { describe, expect, it } from 'bun:test'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import { registerWorkspaceGuiHandlers } from '../workspace'
import { MAX_TOKEN_LENGTH } from '../remote-validation'

type Handler = (ctx: unknown, ...args: unknown[]) => Promise<{ ok: boolean; error?: string }>

function register(): Handler {
  const handlers = new Map<string, Handler>()
  const server = { handle: (channel: string, fn: Handler) => { handlers.set(channel, fn) } }
  registerWorkspaceGuiHandlers(server as never, { windowManager: undefined } as never)
  return handlers.get(RPC_CHANNELS.remote.TEST_CONNECTION)!
}

describe('remote:testConnection: argument validation', () => {
  // None of these may open a connection: a bad argument returns a failed test straight away.
  const cases: Array<[string, unknown, unknown, string]> = [
    ['ftp scheme', 'ftp://remote.example.ts.net', 'tok', 'ws:// or wss://'],
    ['file scheme', 'file:///etc/passwd', 'tok', 'ws:// or wss://'],
    ['javascript scheme', 'javascript:alert(1)', 'tok', 'ws:// or wss://'],
    ['http URL credentials', 'http://user:pw@remote.example.ts.net', 'tok', 'credentials'],
    ['https fragment', 'https://remote.example.ts.net/#x', 'tok', 'fragment'],
    ['URL credentials', 'wss://user:pw@remote.example.ts.net', 'tok', 'credentials'],
    ['username only', 'ws://user@remote.example.ts.net', 'tok', 'credentials'],
    ['fragment', 'wss://remote.example.ts.net/#x', 'tok', 'fragment'],
    ['not a URL', 'not a url', 'tok', 'not a valid URL'],
    ['non-string url', { toString: () => 'wss://x' }, 'tok', 'url must be a string'],
    ['empty token', 'wss://remote.example.ts.net', '', 'token is required'],
    ['non-string token', 'wss://remote.example.ts.net', 42, 'token must be a string'],
    ['oversized token', 'wss://remote.example.ts.net', 'a'.repeat(MAX_TOKEN_LENGTH + 1), 'token is too long'],
  ]
  for (const [label, url, token, message] of cases) {
    it(`refuses ${label}`, async () => {
      const result = await register()(null, url, token)
      expect(result.ok).toBe(false)
      expect(result.error).toContain(message)
    })
  }
})
