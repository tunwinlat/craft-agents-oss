import { randomUUID } from 'node:crypto'
import { lstat, mkdir } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { renderNativeCodexPilotPage } from './native-codex-pilot-page'
import { createNativeCodexChatPilot, NativeCodexPilotError, type NativeCodexTurn } from './native-codex-chat-pilot'
import { CodexAppServerClient, OPERATOR_PROFILE_DISABLED_FEATURES, startCodexDeviceLogin, type CodexLoginOutcome, type CodexReadOnlyTurn, type NativeCodexSessionRuntime } from '@craft-agent/shared/agent/codex'

const PILOT_PATH = '/codex-pilot'
export const NATIVE_CODEX_APP_PATH = '/native-codex.html'
const API_PATH = '/api/codex-pilot'
const PRIVATE_HEADERS = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' }

type Json = Record<string, unknown>
type Rpc = Pick<CodexAppServerClient, 'request' | 'onNotification' | 'close'>
  & Partial<Pick<CodexAppServerClient, 'isClosed' | 'onClose' | 'closeAndWait'>>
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
  readonly hasBuiltApp: boolean
  /** Present only if the normal session backend was explicitly configured. */
  readonly normalSessionRuntime?: NativeCodexSessionRuntime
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
  return CodexAppServerClient.start({
    executable, cwd: profile, env: { HOME: profile, CODEX_HOME: profile, PATH: '/usr/bin:/bin' },
    disabledFeatures: OPERATOR_PROFILE_DISABLED_FEATURES,
  })
}

/** Opt-in staging connection; the optional chat runner never falls back to Pi. */
export function createNativeCodexPilot(options: {
  publicOrigin: string
  openClient: () => Promise<Rpc>
  openTurn?: (resumeThreadId?: string) => Promise<NativeCodexTurn>
  openNormalTurn?: NativeCodexSessionRuntime
  activateNormalConnection?: () => void
  builtPage?: string
}): NativeCodexPilot {
  const origin = new URL(options.publicOrigin)
  if (origin.origin !== options.publicOrigin || origin.protocol !== 'https:') throw new Error('The Codex pilot requires a canonical HTTPS origin')
  let connection: Promise<Rpc> | undefined
  let active: Attempt | undefined
  let busy = false
  let disposed = false
  let ordinaryTurn: CodexReadOnlyTurn | undefined
  let lastAccount: PublicAccount | null = null
  const chat = options.openTurn && createNativeCodexChatPilot(options.openTurn)

  async function closeLoginClient() {
    const pending = connection
    connection = undefined
    const rpc = await pending
    if (rpc?.closeAndWait) await rpc.closeAndWait()
    else rpc?.close()
  }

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

  async function account(readDuringMutation = false): Promise<PublicAccount | null> {
    if (ordinaryTurn || chat?.isRunning || (busy && !readDuringMutation)) return lastAccount
    const rpc = await session()
    const result = object(await rpc.request('account/read', { refreshToken: false }))
    const account = object(result?.account)
    lastAccount = account?.type === 'chatgpt'
      ? { plan: boundedText(account.planType), workspace: boundedText(account.workspaceName) }
      : null
    return lastAccount
  }

  function available() {
    return !disposed && !busy && !ordinaryTurn && !chat?.isRunning && active?.status !== 'waiting'
  }

  const normalSessionRuntime: NativeCodexSessionRuntime | undefined = options.openNormalTurn && (async input => {
    if (!available()) throw new Error('Another Native Codex action is running.')
    busy = true
    try {
      if (!(await account(true))) throw new Error('Sign in to Native Codex in Craft before starting a normal session.')
      await closeLoginClient()
      const handle = await options.openNormalTurn!(input)
      let closing: Promise<void> | undefined
      const closeAndWait = () => {
        if (!closing) closing = (async () => {
          try {
            if (handle.closeAndWait) await handle.closeAndWait()
            else handle.close()
          } finally { if (ordinaryTurn === wrapped) ordinaryTurn = undefined }
        })()
        return closing
      }
      const wrapped: CodexReadOnlyTurn = {
        threadId: handle.threadId,
        run: (...args) => handle.run(...args),
        interrupt: () => handle.interrupt(),
        close: () => { void closeAndWait().catch(() => undefined) },
        closeAndWait,
      }
      if (disposed) { await closeAndWait(); throw new Error('Native Codex is closing.') }
      ordinaryTurn = wrapped
      return wrapped
    } finally { busy = false }
  })

  async function handleAuthenticated(req: Request): Promise<Response> {
    const path = new URL(req.url).pathname
    if (path === PILOT_PATH && req.method === 'GET') {
      return options.builtPage ? Response.redirect(NATIVE_CODEX_APP_PATH, 302) : renderNativeCodexPilotPage()
    }
    if (path === NATIVE_CODEX_APP_PATH && req.method === 'GET' && options.builtPage) {
      return new Response(Bun.file(options.builtPage), {
        headers: {
          ...PRIVATE_HEADERS, 'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
        },
      })
    }
    if (path !== API_PATH || req.method !== 'POST') return json({ error: 'Not found' }, 404)
    // Strict request origin and content type protect this authenticated mutation API from CSRF.
    if (req.headers.get('Origin') !== origin.origin || req.headers.get('Content-Type')?.split(';')[0]?.trim() !== 'application/json') {
      return json({ error: 'Invalid request origin or format' }, 403)
    }
    let body: Json | undefined
    try {
      const input = await req.text()
      if (input.length > 48_000) return json({ error: 'Request exceeds the staging limit' }, 413)
      body = object(JSON.parse(input))
    } catch { return json({ error: 'Invalid request' }, 400) }
    try {
      if (body?.action === 'account') return json({ account: await account() })
      if (body?.action === 'use-for-new-sessions') {
        if (!normalSessionRuntime || !options.activateNormalConnection) return json({ error: 'Native Codex is not available for normal sessions yet.' }, 409)
        if (!available()) return json({ error: 'Stop the pending Native Codex action first.' }, 409)
        busy = true
        try {
          if (!(await account(true))) return json({ error: 'Sign in to ChatGPT to use Native Codex for new sessions.' }, 409)
          options.activateNormalConnection()
          return json({ defaultConnection: 'chatgpt-codex-native' })
        } finally { busy = false }
      }
      if (body?.action === 'chat-start') {
        if (!chat) return json({ error: 'Native Codex test chat is unavailable' }, 404)
        if (!available()) {
          return json({ error: 'Another native Codex action is running.' }, 409)
        }
        busy = true
        try {
          if (!(await account(true))) return json({ error: 'Sign in to ChatGPT before starting a native test chat.' }, 409)
          await closeLoginClient()
          return json(chat.start(body))
        } finally { busy = false }
      }
      if (body?.action === 'chat-poll' && chat) return json(chat.poll(body))
      if (body?.action === 'chat-stop' && chat) return json(chat.stop(body))
      if (body?.action === 'start') {
        if (!available()) return json({ error: 'A native Codex action is already running. Cancel it from its original tab or wait for it to finish.' }, 409)
        busy = true
        try {
          if (await account(true)) return json({ error: 'Disconnect the existing native Codex account before starting another login.' }, 409)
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
        if (!available()) return json({ error: 'Stop the pending native Codex action first.' }, 409)
        busy = true
        try {
          await (await session()).request('account/logout')
          active = undefined
          lastAccount = null
          chat?.reset()
          return json({ account: null })
        } finally { busy = false }
      }
      return json({ error: 'Invalid action' }, 400)
    } catch (error) {
      if (error instanceof NativeCodexPilotError) return json({ error: error.message }, error.status)
      // Do not return raw Codex errors or response data to the browser or logs.
      return json({ error: 'Native Codex did not complete the request. If sign-in was blocked, check whether device-code sign-in is enabled in your ChatGPT security settings.' }, 502)
    }
  }

  return {
    hasBuiltApp: Boolean(options.builtPage),
    normalSessionRuntime,
    matches: path => path === PILOT_PATH || path === API_PATH || (!!options.builtPage && path === NATIVE_CODEX_APP_PATH),
    handleAuthenticated,
    dispose() {
      disposed = true
      chat?.dispose()
      ordinaryTurn?.close()
      void active?.cancel().catch(() => undefined)
      void closeLoginClient().catch(() => undefined)
    },
  }
}
