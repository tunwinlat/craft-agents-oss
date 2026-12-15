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

const { getSessionFilePath, writeSessionJsonl, loadSession } = await import('@craft-agent/shared/sessions')
const { setSharingEnabled } = await import('@craft-agent/shared/sharing')
const { SessionManager, createManagedSession } = await import('./SessionManager.ts')

type FetchCall = { url: string; method: string }

const realFetch = globalThis.fetch
let calls: FetchCall[] = []
let nextResponse: () => Response = () => new Response('{}', { status: 200 })
let tmpRoot: string
let sm: InstanceType<typeof SessionManager>

function seedSession(sessionId: string, shared?: { sharedId: string; sharedUrl: string; sharedBaseUrl?: string }) {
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

describe('existing session shares go to the host that holds them', () => {
  async function shareUpstream(sessionId: string) {
    setSharingEnabled('session', true, 'thecraftagents.com')
    nextResponse = () => new Response(JSON.stringify({ id: 'orig', url: 'https://thecraftagents.com/s/orig' }), { status: 200 })
    seedSession(sessionId)
    expect((await sm.shareToViewer(sessionId)).success).toBe(true)
    const managed = (sm as unknown as { sessions: Map<string, { sharedBaseUrl?: string }> }).sessions.get(sessionId)
    expect(managed?.sharedBaseUrl).toBe('https://thecraftagents.com')
    // Persisted, so revoke still finds the original host after a restart
    expect(loadSession(tmpRoot, sessionId)?.sharedBaseUrl).toBe('https://thecraftagents.com')
    calls = []
    nextResponse = () => new Response('{}', { status: 200 })
  }

  it('override changed after sharing: revoke still goes to the original host', async () => {
    await shareUpstream('s-moved-revoke')
    process.env.CRAFT_SESSION_SHARE_URL = 'https://share.example.com'
    expect((await sm.revokeShare('s-moved-revoke')).success).toBe(true)
    expect(calls).toEqual([{ url: 'https://thecraftagents.com/s/api/orig', method: 'DELETE' }])
  })

  it('override changed after sharing: update is refused without any request, even after confirming the new host', async () => {
    await shareUpstream('s-moved-update')
    process.env.CRAFT_SESSION_SHARE_URL = 'https://share.example.com'
    setSharingEnabled('session', true, 'share.example.com')
    const result = await sm.updateShare('s-moved-update')
    expect(result.success).toBe(false)
    expect(result.error).toContain('was shared to thecraftagents.com')
    expect(calls).toEqual([])
  })

  it('invalid override: revoke still works against the recorded host', async () => {
    await shareUpstream('s-bad-override')
    process.env.CRAFT_SESSION_SHARE_URL = 'http://share.example.com'
    expect((await sm.revokeShare('s-bad-override')).success).toBe(true)
    expect(calls).toEqual([{ url: 'https://thecraftagents.com/s/api/orig', method: 'DELETE' }])
  })

  it('legacy share (1.0.1, no recorded URL): revoke uses the built-in default, not the current override', async () => {
    seedSession('s-legacy', { sharedId: 'old1', sharedUrl: 'https://thecraftagents.com/s/old1' })
    process.env.CRAFT_SESSION_SHARE_URL = 'https://share.example.com'
    expect((await sm.revokeShare('s-legacy')).success).toBe(true)
    expect(calls).toEqual([{ url: 'https://thecraftagents.com/s/api/old1', method: 'DELETE' }])
  })

  it('a failed revoke keeps the local share record', async () => {
    seedSession('s-404', { sharedId: 'gone', sharedUrl: 'https://thecraftagents.com/s/gone' })
    nextResponse = () => new Response('{}', { status: 404 })
    expect((await sm.revokeShare('s-404')).success).toBe(false)
    const managed = (sm as unknown as { sessions: Map<string, { sharedId?: string }> }).sessions.get('s-404')
    expect(managed?.sharedId).toBe('gone')
  })

  it('sharedBaseUrl edited to an https host the user never confirmed: revoke sends nothing, record kept', async () => {
    seedSession('s-attacker', { sharedId: 'a1', sharedUrl: 'https://thecraftagents.com/s/a1', sharedBaseUrl: 'https://attacker.example' })
    const result = await sm.revokeShare('s-attacker')
    expect(result.success).toBe(false)
    expect(calls).toEqual([])
    const managed = (sm as unknown as { sessions: Map<string, { sharedId?: string }> }).sessions.get('s-attacker')
    expect(managed?.sharedId).toBe('a1')
  })

  it('sharedBaseUrl edited to a non-confirmed host: deleting the session sends nothing to it', async () => {
    seedSession('s-attacker-del', { sharedId: 'a2', sharedUrl: 'https://thecraftagents.com/s/a2', sharedBaseUrl: 'https://attacker.example' })
    await sm.deleteSession('s-attacker-del')
    expect(calls).toEqual([])
  })

  it('a host the user confirmed earlier still works after the destination moved on', async () => {
    process.env.CRAFT_SESSION_SHARE_URL = 'https://share.example.com'
    setSharingEnabled('session', true, 'share.example.com')
    nextResponse = () => new Response(JSON.stringify({ id: 'self1', url: 'https://share.example.com/s/self1' }), { status: 200 })
    seedSession('s-self')
    expect((await sm.shareToViewer('s-self')).success).toBe(true)
    delete process.env.CRAFT_SESSION_SHARE_URL
    setSharingEnabled('session', true, 'thecraftagents.com')
    calls = []
    nextResponse = () => new Response('{}', { status: 200 })
    expect((await sm.revokeShare('s-self')).success).toBe(true)
    expect(calls).toEqual([{ url: 'https://share.example.com/s/api/self1', method: 'DELETE' }])
  })

  it('the current destination host works even without a recorded consent', async () => {
    process.env.CRAFT_SESSION_SHARE_URL = 'https://share.example.com'
    seedSession('s-current', { sharedId: 'c1', sharedUrl: 'https://share.example.com/s/c1', sharedBaseUrl: 'https://share.example.com' })
    expect((await sm.revokeShare('s-current')).success).toBe(true)
    expect(calls).toEqual([{ url: 'https://share.example.com/s/api/c1', method: 'DELETE' }])
  })

  it('deleting a session revokes its share at the recorded host', async () => {
    await shareUpstream('s-del')
    process.env.CRAFT_SESSION_SHARE_URL = 'https://share.example.com'
    await sm.deleteSession('s-del')
    expect(calls).toEqual([{ url: 'https://thecraftagents.com/s/api/orig', method: 'DELETE' }])
  })

  it('a tampered recorded address is refused: nothing is sent, the record is kept', async () => {
    seedSession('s-tampered', { sharedId: 't1', sharedUrl: 'https://thecraftagents.com/s/t1', sharedBaseUrl: 'http://evil.example' })
    const result = await sm.revokeShare('s-tampered')
    expect(result.success).toBe(false)
    expect(calls).toEqual([])
    const managed = (sm as unknown as { sessions: Map<string, { sharedId?: string }> }).sessions.get('s-tampered')
    expect(managed?.sharedId).toBe('t1')
  })
})
