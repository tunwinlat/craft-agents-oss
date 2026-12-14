import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import * as backend from '@craft-agent/shared/agent/backend'
import * as config from '@craft-agent/shared/config'
import type { LlmConnection } from '@craft-agent/shared/config'
import { setNativeCodexHost } from '@craft-agent/shared/agent/codex'
import type { HandlerFn, RequestContext, RpcServer } from '@craft-agent/server-core/transport'
import type { HandlerDeps } from '../handler-deps'
import { invalidateNativeCodexAccountStatus, NATIVE_CODEX_SIGN_OUT_INCOMPLETE_ERROR } from '../../services/native-codex-account'
import { NATIVE_CODEX_SIGNED_OUT_ERROR, registerLlmConnectionsHandlers } from './llm-connections'

// Native Codex connection status (#20): "Validate connection" and the connection list report the
// runtime's ChatGPT sign-in, not just local readiness. A fake `codex app-server` with a
// file-backed account stands in for the runtime (auth.json in $CODEX_HOME = signed in).
const FAKE_SERVER = String.raw`
import { existsSync, rmSync } from 'node:fs';
import { createInterface } from 'node:readline';
const home = process.env.CODEX_HOME;
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method } = JSON.parse(line);
  if (method === 'account/read') return send({ id, result: { account: existsSync(home + '/auth.json') ? { type: 'chatgpt' } : null } });
  if (method === 'account/logout') { if (!existsSync(home + '/keep-auth-on-logout')) rmSync(home + '/auth.json', { force: true }); return send({ id, result: {} }); }
  if (id !== undefined) send({ id, result: {} });
});
`

const CODEX: LlmConnection = {
  slug: 'chatgpt-codex', name: 'ChatGPT / Codex (native)', providerType: 'codex', authType: 'none', createdAt: 1,
} as LlmConnection
const ctx: RequestContext = { clientId: 'client-1', workspaceId: 'ws-1', webContentsId: 1 }

let dir: string
let profile: string
const spies: Array<{ mockRestore(): void }> = []

function harness() {
  const handlers = new Map<string, HandlerFn>()
  const pushes: string[] = []
  let releases = 0
  const server: RpcServer = {
    handle(channel, handler) { handlers.set(channel, handler) },
    push(channel) { pushes.push(channel) },
    async invokeClient() { return undefined },
    hasClientCapability() { return false },
    findClientsWithCapability() { return [] },
  }
  const quiet = { info() {}, warn() {}, error() {}, debug() {} }
  const deps = {
    sessionManager: { releaseNativeCodexClients: async () => { releases++ } },
    oauthFlowStore: {},
    platform: { logger: quiet },
  } as unknown as HandlerDeps
  registerLlmConnectionsHandlers(server, deps)
  const call = (channel: string, ...args: unknown[]) => handlers.get(channel)!(ctx, ...args)
  return { call, pushes, releases: () => releases }
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'craft-codex-status-'))
  profile = join(dir, 'profile')
  mkdirSync(profile)
  const executable = join(dir, 'codex')
  writeFileSync(executable, `#!${process.execPath}\n${FAKE_SERVER}`, { mode: 0o700 })
  setNativeCodexHost({ executable, profileDir: profile, pathDirs: [dir], disabledFeatures: [] })
  invalidateNativeCodexAccountStatus()
  // No config reads: the stored connection list is just the Native Codex connection.
  spies.push(spyOn(config, 'getLlmConnections').mockReturnValue([CODEX]))
  spies.push(spyOn(config, 'getLlmConnection').mockImplementation(slug => (slug === CODEX.slug ? CODEX : null)))
  spies.push(spyOn(config, 'getDefaultLlmConnection').mockReturnValue(CODEX.slug))
  spies.push(spyOn(config, 'touchLlmConnection').mockImplementation(() => {}))
  // The shared validation (readiness only) for the stored connection, without reading config.json.
  spies.push(spyOn(backend, 'validateStoredBackendConnection').mockImplementation(async () => backend.validateNativeCodexConnection(CODEX)))
})

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore()
  setNativeCodexHost(undefined)
  invalidateNativeCodexAccountStatus()
  rmSync(dir, { recursive: true, force: true })
})

describe('Native Codex connection status (#20)', () => {
  it('signed in: the list shows authenticated and validation succeeds', async () => {
    writeFileSync(join(profile, 'auth.json'), '{}')
    const { call } = harness()
    const [listed] = await call(RPC_CHANNELS.llmConnections.LIST_WITH_STATUS) as Array<Record<string, unknown>>
    expect(listed).toMatchObject({ slug: CODEX.slug, isAuthenticated: true, isDefault: true })
    expect(await call(RPC_CHANNELS.llmConnections.TEST, CODEX.slug)).toEqual({ success: true })
  })

  it('signed out: the list shows not authenticated and validation fails', async () => {
    const { call } = harness()
    const [listed] = await call(RPC_CHANNELS.llmConnections.LIST_WITH_STATUS) as Array<Record<string, unknown>>
    expect(listed).toMatchObject({ isAuthenticated: false, authError: NATIVE_CODEX_SIGNED_OUT_ERROR })
    expect(await call(RPC_CHANNELS.llmConnections.TEST, CODEX.slug)).toEqual({ success: false, error: NATIVE_CODEX_SIGNED_OUT_ERROR })
  })

  it('sign-out releases live sessions, tells clients, and the status follows at once', async () => {
    writeFileSync(join(profile, 'auth.json'), '{}')
    const { call, pushes, releases } = harness()
    expect((await call(RPC_CHANNELS.llmConnections.LIST_WITH_STATUS) as Array<Record<string, unknown>>)[0]!.isAuthenticated).toBe(true)

    expect(await call(RPC_CHANNELS.codex.LOGOUT)).toEqual({ success: true })
    expect(releases()).toBe(1) // before the logout, with new starts held at the gate
    expect(pushes).toContain(RPC_CHANNELS.llmConnections.CHANGED)
    // The cached "signed in" from just before is gone.
    expect((await call(RPC_CHANNELS.llmConnections.LIST_WITH_STATUS) as Array<Record<string, unknown>>)[0]!.isAuthenticated).toBe(false)
  })

  it('F3: a sign-out that leaves a sign-in behind reports failure to the UI', async () => {
    writeFileSync(join(profile, 'auth.json'), '{}')
    writeFileSync(join(profile, 'keep-auth-on-logout'), '')
    const { call, pushes } = harness()
    expect(await call(RPC_CHANNELS.codex.LOGOUT)).toEqual({ success: false, error: NATIVE_CODEX_SIGN_OUT_INCOMPLETE_ERROR })
    expect(pushes).toContain(RPC_CHANNELS.llmConnections.CHANGED)
    expect((await call(RPC_CHANNELS.llmConnections.LIST_WITH_STATUS) as Array<Record<string, unknown>>)[0]!.isAuthenticated).toBe(true)
  })

  it('no runtime: readiness fails before any account read', async () => {
    setNativeCodexHost(undefined)
    const { call } = harness()
    const result = await call(RPC_CHANNELS.llmConnections.TEST, CODEX.slug) as { success: boolean; error?: string }
    expect(result.success).toBe(false)
    expect(result.error).toContain('not available')
  })
})
