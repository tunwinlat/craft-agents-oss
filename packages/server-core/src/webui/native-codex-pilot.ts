import { randomUUID } from 'node:crypto'
import { lstat, mkdir } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { renderNativeCodexPilotPage } from './native-codex-pilot-page'
import { CodexAppServerClient, startCodexDeviceLogin, type CodexLoginOutcome } from '@craft-agent/shared/agent/codex'

const PILOT_PATH = '/codex-pilot'
const API_PATH = '/api/codex-pilot'
const PRIVATE_HEADERS = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' }

type Json = Record<string, unknown>
type Rpc = Pick<CodexAppServerClient, 'request' | 'onNotification' | 'close'> & Partial<Pick<CodexAppServerClient, 'isClosed' | 'onClose'>>
type PublicAccount = { plan: string | null; workspace: string | null }
type Attempt = { id: string; status: 'waiting' | CodexLoginOutcome; cancel(): Promise<void> }

function object(value: unknown): Json | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined
}

function json(response: Json, status = 200): Response {
  return Response.json(response, { status, headers: PRIVATE_HEADERS })
}

function boundedText(value: unknown): string | null {
  return typeof value === 'string' ? value.slice(0, 160) : null
}

export interface NativeCodexPilot {
  matches(path: string): boolean
  handleAuthenticated(req: Request): Promise<Response>
  dispose(): void
}

export async function openIsolatedCodexProfile(executable: string, profile: string): Promise<CodexAppServerClient> {
  if (!isAbsolute(executable) || !isAbsolute(profile)) throw new Error('Codex pilot paths must be absolute')
  await mkdir(profile, { recursive: true, mode: 0o700 })
  const actual = await lstat(profile)
  if (!actual.isDirectory() || actual.uid !== process.getuid?.() || (actual.mode & 0o077) !== 0) {
    throw new Error('The Codex pilot profile must be a private directory owned by the server user')
  }
  return CodexAppServerClient.start({ executable, cwd: profile, env: { HOME: profile, CODEX_HOME: profile, PATH: '/usr/bin:/bin' } })
}

/** Authentication-only pilot; never starts a model turn or inherits Pi credentials. */
export function createNativeCodexPilot(options: {
  publicOrigin: string
  openClient: () => Promise<Rpc>
}): NativeCodexPilot {
  const origin = new URL(options.publicOrigin)
  if (origin.origin !== options.publicOrigin || origin.protocol !== 'https:') throw new Error('The Codex pilot requires a canonical HTTPS origin')
  let connection: Promise<Rpc> | undefined
  let active: Attempt | undefined
  let busy = false
  let disposed = false

  async function session(): Promise<Rpc> {
    if (disposed) throw new Error('Codex pilot is unavailable')
    for (let tries = 0; tries < 2; tries++) {
      if (!connection) connection = options.openClient().catch(error => { connection = undefined; throw error })
      const candidate = connection
      const rpc = await candidate
      if (!rpc.isClosed) return rpc
      if (connection === candidate) connection = undefined
    }
    throw new Error('The native Codex runtime is not staying up')
  }

  async function account(): Promise<PublicAccount | null> {
    const rpc = await session()
    const result = object(await rpc.request('account/read', { refreshToken: false }))
    const account = object(result?.account)
    if (account?.type !== 'chatgpt') return null
    return { plan: boundedText(account.planType), workspace: boundedText(account.workspaceName) }
  }

  async function handleAuthenticated(req: Request): Promise<Response> {
    const path = new URL(req.url).pathname
    if (path === PILOT_PATH && req.method === 'GET') return renderNativeCodexPilotPage()
    if (path !== API_PATH || req.method !== 'POST') return json({ error: 'Not found' }, 404)
    // Strict request origin and content type protect this authenticated mutation API from CSRF.
    if (req.headers.get('Origin') !== origin.origin || req.headers.get('Content-Type')?.split(';')[0]?.trim() !== 'application/json') {
      return json({ error: 'Invalid request origin or format' }, 403)
    }
    let body: Json | undefined
    try { body = object(await req.json()) } catch { return json({ error: 'Invalid request' }, 400) }
    try {
      if (body?.action === 'account') return json({ account: await account() })
      if (body?.action === 'start') {
        if (busy || active?.status === 'waiting') return json({ error: 'A sign-in attempt is already running. Cancel it from its original tab or wait for it to expire.' }, 409)
        busy = true
        try {
          if (await account()) return json({ error: 'Disconnect the existing native Codex account before starting another login.' }, 409)
          const flow = await startCodexDeviceLogin(await session())
          const attempt: Attempt = { id: randomUUID(), status: 'waiting', cancel: flow.cancel }
          active = attempt
          void flow.completion.then(status => { attempt.status = status })
          // Return the code only once, to the requesting browser. Never cache or log it here.
          return json({ id: attempt.id, verificationUrl: flow.verificationUrl, userCode: flow.userCode })
        } finally { busy = false }
      }
      if (body?.action === 'status' || body?.action === 'cancel') {
        if (!active || body.id !== active.id) return json({ error: 'Sign-in attempt not found' }, 404)
        if (body.action === 'cancel') await active.cancel()
        return json({ status: active.status, ...(active.status === 'connected' ? { account: await account() } : {}) })
      }
      if (body?.action === 'disconnect') {
        if (busy || active?.status === 'waiting') return json({ error: 'Cancel the pending sign-in first.' }, 409)
        busy = true
        try {
          await (await session()).request('account/logout')
          active = undefined
          return json({ account: null })
        } finally { busy = false }
      }
      return json({ error: 'Invalid action' }, 400)
    } catch {
      // Do not return raw Codex errors or response data to the browser or logs.
      return json({ error: 'Native Codex did not complete the request. If sign-in was blocked, check whether device-code sign-in is enabled in your ChatGPT security settings.' }, 502)
    }
  }

  return {
    matches: path => path === PILOT_PATH || path === API_PATH,
    handleAuthenticated,
    dispose() {
      disposed = true
      void active?.cancel().catch(() => undefined)
      void connection?.then(rpc => rpc.close(), () => undefined)
    },
  }
}
