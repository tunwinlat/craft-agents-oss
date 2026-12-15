/**
 * Session sharing is opt-in (#71), enforced in SessionManager itself so a
 * client calling the `shareToViewer` / `updateShare` session commands over RPC
 * directly is refused too. Revoking a share is never gated.
 *
 * Isolated: CRAFT_CONFIG_DIR must point at a temp dir before config/storage.ts
 * is first imported, and the test swaps globalThis.fetch.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const configDir = mkdtempSync(join(tmpdir(), 'session-share-config-'))
process.env.CRAFT_CONFIG_DIR = configDir

const { getSessionFilePath, writeSessionJsonl } = await import('@craft-agent/shared/sessions')
const { setSharingEnabled } = await import('@craft-agent/shared/sharing')
const { SessionManager, createManagedSession } = await import('./SessionManager.ts')

type FetchCall = { url: string; method: string }

const realFetch = globalThis.fetch
let calls: FetchCall[] = []
let nextResponse: () => Response = () => new Response('{}', { status: 200 })
let tmpRoot: string
let sm: InstanceType<typeof SessionManager>

function seedSession(sessionId: string, shared?: { sharedId: string; sharedUrl: string }) {
  const workspace = { id: 'ws_test', name: 'Test Workspace', rootPath: tmpRoot, createdAt: Date.now() } as never
  const filePath = getSessionFilePath(tmpRoot, sessionId)
  mkdirSync(dirname(filePath), { recursive: true })
  writeSessionJsonl(filePath, {
    id: sessionId,
    workspaceRootPath: tmpRoot,
    name: 'shared session',
    createdAt: Date.now(),
    lastUsedAt: Date.now(),
    messages: [],
    ...(shared ?? {}),
  } as never)
  const managed = createManagedSession({ id: sessionId, name: 'shared session', createdAt: Date.now(), ...(shared ?? {}) }, workspace)
  ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(sessionId, managed)
}

beforeEach(() => {
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({ workspaces: [] }))
  delete process.env.CRAFT_SESSION_SHARE_URL
  tmpRoot = mkdtempSync(join(tmpdir(), 'session-share-ws-'))
  sm = new SessionManager()
  calls = []
  nextResponse = () => new Response('{}', { status: 200 })
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), method: init?.method ?? 'GET' })
    return nextResponse()
  }) as typeof fetch
})

afterEach(() => {
  globalThis.fetch = realFetch
  rmSync(tmpRoot, { recursive: true, force: true })
})

afterAll(() => {
  delete process.env.CRAFT_SESSION_SHARE_URL
  rmSync(configDir, { recursive: true, force: true })
})

describe('session sharing gate', () => {
  it('refuses shareToViewer while sharing is off and sends nothing', async () => {
    seedSession('s-off')
    const result = await sm.shareToViewer('s-off')
    expect(result).toMatchObject({ success: false, code: 'SHARING_DISABLED' })
    expect(result.error).not.toMatch(/^SHARING_/)
    expect(calls).toEqual([])
  })

  it('refuses updateShare for a session shared under 1.0.1 and sends nothing', async () => {
    seedSession('s-old', { sharedId: 'abc', sharedUrl: 'https://thecraftagents.com/s/abc' })
    const result = await sm.updateShare('s-old')
    expect(result).toMatchObject({ success: false, code: 'SHARING_DISABLED' })
    expect(calls).toEqual([])
  })

  it('revokeShare still works while sharing is off', async () => {
    seedSession('s-revoke', { sharedId: 'abc', sharedUrl: 'https://thecraftagents.com/s/abc' })
    const result = await sm.revokeShare('s-revoke')
    expect(result.success).toBe(true)
    expect(calls).toEqual([{ url: 'https://thecraftagents.com/s/api/abc', method: 'DELETE' }])
  })

  it('uploads to the confirmed host once the user opted in', async () => {
    setSharingEnabled('session', true, 'thecraftagents.com')
    nextResponse = () => new Response(JSON.stringify({ id: 'new1', url: 'https://thecraftagents.com/s/new1' }), { status: 200 })
    seedSession('s-on')
    const result = await sm.shareToViewer('s-on')
    expect(result).toEqual({ success: true, url: 'https://thecraftagents.com/s/new1' })
    expect(calls).toEqual([{ url: 'https://thecraftagents.com/s/api', method: 'POST' }])
  })

  it('refuses again when the destination changes, until the new host is confirmed', async () => {
    setSharingEnabled('session', true, 'thecraftagents.com')
    process.env.CRAFT_SESSION_SHARE_URL = 'https://share.example.com'
    seedSession('s-moved')
    const refused = await sm.shareToViewer('s-moved')
    expect(refused).toMatchObject({ success: false, code: 'SHARING_CONSENT_REQUIRED' })
    expect(calls).toEqual([])

    setSharingEnabled('session', true, 'share.example.com')
    nextResponse = () => new Response(JSON.stringify({ id: 'm1', url: 'https://share.example.com/s/m1' }), { status: 200 })
    const shared = await sm.shareToViewer('s-moved')
    expect(shared.success).toBe(true)
    expect(calls).toEqual([{ url: 'https://share.example.com/s/api', method: 'POST' }])
  })
})
