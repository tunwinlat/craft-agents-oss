import { randomBytes, randomUUID } from 'node:crypto'
import { lstat, mkdir } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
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
    if (path === PILOT_PATH && req.method === 'GET') return pilotPage()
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

function pilotPage(): Response {
  const nonce = randomBytes(18).toString('base64')
  const page = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Craft Agents · Native Codex pilot</title>
<style nonce="${nonce}">:root{color-scheme:light dark}body{max-width:36rem;margin:10vh auto;padding:0 1.25rem;font:1rem/1.5 system-ui}h1{line-height:1.15}button,a{font:inherit}button{padding:.55rem .8rem;cursor:pointer}code{font-size:1.5rem;letter-spacing:.08em}#status{min-height:2lh}[hidden]{display:none!important}section{margin-top:1rem;padding:1rem;border:1px solid GrayText;border-radius:.6rem}</style></head>
<body><main><p>Craft Agents · Staging</p><h1>ChatGPT / Codex (native)</h1><p>This pilot connects your ChatGPT account to the bundled Codex runtime. It does not change your Pi connection or start a session.</p>
<p id="status" role="status" aria-live="polite">Checking connection…</p>
<button id="start" hidden>Sign in with ChatGPT</button> <button id="disconnect" hidden>Disconnect Codex</button> <button id="retry" hidden>Retry connection</button>
<section id="flow" hidden><h2>Verify on OpenAI</h2><p>Enter this one-time code on OpenAI’s page. Don’t share it in chat.</p><p><code id="code"></code></p>
<p><a id="verify" target="_blank" rel="noopener noreferrer">Open OpenAI verification page ↗</a></p><button id="cancel">Cancel sign-in</button></section>
</main>
<script nonce="${nonce}">
const status = document.querySelector('#status');
const start = document.querySelector('#start');
const disconnect = document.querySelector('#disconnect');
const retry = document.querySelector('#retry');
const flow = document.querySelector('#flow');
const verify = document.querySelector('#verify');
const code = document.querySelector('#code');
let flowId = null, timer = null;
async function request(action, id) {
  const result = await fetch('/api/codex-pilot', { method: 'POST', credentials: 'same-origin', headers: {'Content-Type':'application/json'}, body: JSON.stringify({action,id}) });
  if (result.status === 401) { location.href='/login'; throw new Error('Craft sign-in required.'); }
  const data = await result.json();
  if (!result.ok) throw new Error(data.error || 'Request failed');
  return data;
}
function clearFlow() { clearTimeout(timer); timer = null; flowId = null; code.textContent = ''; verify.removeAttribute('href'); flow.hidden = true; }
function showAccount(account) {
  clearFlow(); start.hidden = Boolean(account); disconnect.hidden = !account;
  status.textContent = account ? 'Connected to ChatGPT' + (account.plan ? ' (' + account.plan + ')' : '') + (account.workspace ? ' · ' + account.workspace : '') + '.' : 'Not connected.';
}
async function poll(id) {
  try {
    const result = await request('status', id);
    if (id !== flowId) return;
    if (result.status === 'waiting') { timer = setTimeout(() => poll(id), 1500); return; }
    showAccount(result.account);
    if (!result.account) status.textContent = result.status === 'expired' ? 'Code expired. Request a new one.' : result.status === 'canceled' ? 'Sign-in canceled.' : 'Sign-in did not complete. Check whether device-code login is enabled, then try again.';
  } catch (error) {
    if (id === flowId) { status.textContent = error.message; timer = setTimeout(() => poll(id), 4000); }
  }
}
start.addEventListener('click', async () => {
  start.disabled = true;
  status.textContent = 'Opening a native Codex sign-in…';
  try {
    const pending = await request('start');
    flowId = pending.id; code.textContent = pending.userCode; verify.href = pending.verificationUrl;
    flow.hidden = false; start.hidden = true; status.textContent = 'Waiting for you to verify on OpenAI…';
    void poll(flowId);
  } catch (error) { status.textContent = error.message; }
  finally { start.disabled = false; }
});
document.querySelector('#cancel').addEventListener('click', async () => {
  if (!flowId) return;
  try { await request('cancel', flowId); showAccount(null); status.textContent = 'Sign-in canceled.'; }
  catch (error) { status.textContent = error.message; }
});
disconnect.addEventListener('click', async () => {
  if (!confirm('Disconnect the native Codex account in this staging pilot?')) return;
  try { showAccount((await request('disconnect')).account); } catch (error) { status.textContent = error.message; }
});
async function loadAccount() {
  retry.hidden = true;
  status.textContent = 'Checking connection…';
  try { showAccount((await request('account')).account); }
  catch (error) { status.textContent = error.message; retry.hidden = false; }
}
retry.addEventListener('click', loadAccount);
void loadAccount();
</script></body></html>`
  return new Response(page, { headers: {
    ...PRIVATE_HEADERS,
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
  } })
}
