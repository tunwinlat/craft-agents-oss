import {
  getNativeCodexHost, startCodexSessionClient, startNativeCodexDeviceLogin, type NativeCodexHost,
} from '@craft-agent/shared/agent/codex'

/**
 * Native Codex account (ChatGPT sign-in) for the AI settings / onboarding flow. Runs short-lived
 * app-servers on Craft's Codex profile; sessions pick the sign-in up on their next start.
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

export async function getNativeCodexAccountStatus(): Promise<NativeCodexAccountStatus> {
  if (!getNativeCodexHost()) return { available: false, signedIn: false }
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

/**
 * ChatGPT device sign-in: reports the code via `onDeviceCode`, then waits for the user to approve
 * it in the browser. Resolves when signed in; rejects on cancel/expiry/failure.
 */
export async function signInNativeCodex(onDeviceCode: (code: { userCode: string; verificationUri: string }) => void): Promise<void> {
  await cancelNativeCodexSignIn()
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

export async function signOutNativeCodex(): Promise<void> {
  await withClient(client => client.request('account/logout', {}, 30_000))
}
