import {
  getNativeCodexHost, startCodexSessionClient, startNativeCodexDeviceLogin, type NativeCodexHost,
} from '@craft-agent/shared/agent/codex'

/**
 * Native Codex account (ChatGPT sign-in) for the AI settings / onboarding flow. Runs short-lived
 * app-servers on Craft's Codex profile. Live session app-servers keep the tokens they started with,
 * so sign-out and sign-in release them (`releaseSessions`); they restart on the next message.
 */

export interface NativeCodexAccountStatus {
  available: boolean
  signedIn: boolean
  plan?: string
  workspace?: string
  error?: string
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function requireHost(): NativeCodexHost {
  const host = getNativeCodexHost()
  if (!host) throw new Error('The Codex runtime is not available on this server.')
  return host
}

async function withClient<T>(run: (client: Awaited<ReturnType<typeof startCodexSessionClient>>) => Promise<T>): Promise<T> {
  const host = requireHost()
  const client = await startCodexSessionClient(host, host.profileDir)
  try {
    return await run(client)
  } finally {
    await client.closeAndWait().catch(() => undefined)
  }
}

/** How long a status read backs the connection list and "Validate connection". */
export const NATIVE_CODEX_STATUS_TTL_MS = 15_000

let cachedStatus: { status: NativeCodexAccountStatus; at: number; host: NativeCodexHost } | undefined
let inflightStatus: { promise: Promise<NativeCodexAccountStatus>; generation: number } | undefined
/** Bumped by invalidation: a read that started before it never fills the cache. */
let statusGeneration = 0

/** Forget the cached status (sign-in, sign-out, or anything else that changes the account). */
export function invalidateNativeCodexAccountStatus(): void {
  statusGeneration++
  cachedStatus = undefined
  inflightStatus = undefined
}

/** The account status, read from the runtime at most once per `maxAgeMs` (concurrent reads share one). */
export async function getCachedNativeCodexAccountStatus(
  options: { maxAgeMs?: number; now?: () => number } = {},
): Promise<NativeCodexAccountStatus> {
  const { maxAgeMs = NATIVE_CODEX_STATUS_TTL_MS, now = Date.now } = options
  const host = getNativeCodexHost()
  if (!host) return { available: false, signedIn: false }
  if (cachedStatus && cachedStatus.host === host && now() - cachedStatus.at < maxAgeMs) return cachedStatus.status
  if (inflightStatus?.generation === statusGeneration) return inflightStatus.promise
  return getNativeCodexAccountStatus({ now })
}

/** Read the account status from the runtime now (and refresh the cache). */
export async function getNativeCodexAccountStatus(options: { now?: () => number } = {}): Promise<NativeCodexAccountStatus> {
  const host = getNativeCodexHost()
  if (!host) return { available: false, signedIn: false }
  const generation = statusGeneration
  const promise = readNativeCodexAccountStatus()
  inflightStatus = { promise, generation }
  try {
    const status = await promise
    if (generation === statusGeneration) cachedStatus = { status, at: (options.now ?? Date.now)(), host }
    return status
  } finally {
    if (inflightStatus?.promise === promise) inflightStatus = undefined
  }
}

async function readNativeCodexAccountStatus(): Promise<NativeCodexAccountStatus> {
  try {
    return await withClient(async client => {
      const account = object(object(await client.request('account/read', { refreshToken: false }, 30_000))?.account)
      if (account?.type !== 'chatgpt') return { available: true, signedIn: false }
      return {
        available: true,
        signedIn: true,
        ...(typeof account.planType === 'string' && { plan: account.planType }),
        ...(typeof account.workspaceName === 'string' && { workspace: account.workspaceName }),
      }
    })
  } catch (error) {
    return { available: true, signedIn: false, error: error instanceof Error ? error.message : String(error) }
  }
}

let activeLogin: { cancel(): Promise<void> } | null = null

export interface NativeCodexAuthChangeOptions {
  /**
   * Close every live session app-server (resolves once they have exited). Called after a sign-in,
   * and around a sign-out, so no session keeps, refreshes, or writes back the old tokens.
   */
  releaseSessions?: () => Promise<void>
}

/**
 * ChatGPT device sign-in: reports the code via `onDeviceCode`, then waits for the user to approve
 * it in the browser. Resolves when signed in; rejects on cancel/expiry/failure.
 */
export async function signInNativeCodex(
  onDeviceCode: (code: { userCode: string; verificationUri: string }) => void,
  options: NativeCodexAuthChangeOptions = {},
): Promise<void> {
  await cancelNativeCodexSignIn()
  try {
    await signInWithDeviceCode(onDeviceCode)
  } finally {
    invalidateNativeCodexAccountStatus()
  }
  // Signed in: sessions started on another (or no) account restart with this one.
  await options.releaseSessions?.()
}

async function signInWithDeviceCode(onDeviceCode: (code: { userCode: string; verificationUri: string }) => void): Promise<void> {
  await withClient(async client => {
    const flow = await startNativeCodexDeviceLogin(client)
    activeLogin = flow
    try {
      onDeviceCode({ userCode: flow.userCode, verificationUri: flow.verificationUrl })
      const outcome = await flow.completion
      if (outcome !== 'connected') {
        throw new Error(outcome === 'canceled' ? 'Sign-in was cancelled.'
          : outcome === 'expired' ? 'The sign-in code expired. Try again.'
          : 'ChatGPT sign-in failed. If it was blocked, enable device-code sign-in in your ChatGPT security settings.')
      }
    } finally {
      if (activeLogin === flow) activeLogin = null
    }
  })
}

export async function cancelNativeCodexSignIn(): Promise<void> {
  const login = activeLogin
  activeLogin = null
  await login?.cancel().catch(() => undefined)
}

export async function signOutNativeCodex(options: NativeCodexAuthChangeOptions = {}): Promise<void> {
  // Close sessions first so none refreshes and rewrites auth.json after the logout removed it,
  // then again for any app-server a message started (on the old tokens) while the logout ran.
  await options.releaseSessions?.()
  try {
    await withClient(client => client.request('account/logout', {}, 30_000))
  } finally {
    invalidateNativeCodexAccountStatus()
    await options.releaseSessions?.()
  }
}
