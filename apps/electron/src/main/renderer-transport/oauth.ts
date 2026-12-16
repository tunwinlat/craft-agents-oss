/**
 * Sign-in flows that receive the provider's redirect on a loopback listener, run in main.
 *
 * The orchestration is the same code the preload used (`transport/loopback-sign-in.ts`, tested
 * there); what moved is where it runs: the callback server is a Node `http` listener and the
 * browser launch is `shell`, neither of which a sandboxed preload has. One instance per
 * transport host, so "one sign-in per card" holds per window as before.
 */

import { createCallbackServer } from '@craft-agent/shared/auth/callback-server'
import { createSignInRunner, type SourceOAuthArgs, type SourceOAuthResult } from '../../transport/source-oauth'
import {
  runLoopbackChatGptOAuth,
  runLoopbackSourceOAuth,
  type LoopbackSignInDeps,
} from '../../transport/loopback-sign-in'

export interface HostOAuthDeps {
  invoke: (channel: string, ...args: any[]) => Promise<any>
  openExternal: (url: string) => Promise<void>
  /** Aborted when the host is disposed: running sign-ins stop and close their listeners. */
  signal: AbortSignal
  createCallbackServer?: LoopbackSignInDeps['createCallbackServer']
}

export interface HostOAuth {
  performSource(args: unknown): Promise<SourceOAuthResult>
  startChatGpt(connectionSlug: unknown): Promise<{ success: boolean; error?: string }>
  startClaude(): Promise<{ success: boolean; authUrl?: string; error?: string }>
}

function optionalString(value: unknown, what: string): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new Error(`Invalid ${what}`)
  return value
}

/** Check what the renderer sent. Throws on anything that is not a source sign-in request. */
export function parseSourceOAuthArgs(raw: unknown): SourceOAuthArgs {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid sign-in request')
  const value = raw as Record<string, unknown>
  if (typeof value.sourceSlug !== 'string' || value.sourceSlug === '') throw new Error('Invalid source')
  if (value.restart !== undefined && typeof value.restart !== 'boolean') throw new Error('Invalid restart flag')
  return {
    sourceSlug: value.sourceSlug,
    sessionId: optionalString(value.sessionId, 'session'),
    authRequestId: optionalString(value.authRequestId, 'auth request'),
    restart: value.restart as boolean | undefined,
  }
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])

/**
 * A sign-in URL comes from a server (possibly a remote one), so it must be a real web page:
 * https, or http to this machine (a provider or self-hosted IdP on loopback). Nothing else a
 * server could name (custom schemes, mailto:, file:, Windows handlers) is opened.
 */
export function assertOAuthUrl(url: unknown): string {
  if (typeof url !== 'string') throw new Error('Sign-in URL is not valid')
  let parsed: URL
  try {
    parsed = new URL(url.trim())
  } catch {
    throw new Error('Sign-in URL is not valid')
  }
  const loopbackHttp = parsed.protocol === 'http:' && LOOPBACK_HOSTS.has(parsed.hostname)
  if (parsed.protocol !== 'https:' && !loopbackHttp) {
    throw new Error(`Sign-in URL must use https (got ${parsed.protocol})`)
  }
  return parsed.href
}

export function guardedOpenExternal(openExternal: (url: string) => Promise<void>): (url: string) => Promise<void> {
  return async (url) => {
    await openExternal(assertOAuthUrl(url))
  }
}

export function createHostOAuth(deps: HostOAuthDeps): HostOAuth {
  const openExternal = guardedOpenExternal(deps.openExternal)
  const loopbackDeps: LoopbackSignInDeps = {
    invoke: deps.invoke,
    openExternal,
    createCallbackServer: deps.createCallbackServer ?? createCallbackServer,
  }

  const runSource = createSignInRunner((args, restartSignal) => {
    // A restart (the runner's signal) or the window going away both end the flow
    const signal = AbortSignal.any([restartSignal, deps.signal])
    return runLoopbackSourceOAuth(loopbackDeps, args, signal)
  })

  return {
    performSource: async (raw) => {
      try {
        return await runSource(parseSourceOAuthArgs(raw))
      } catch (err) {
        return { success: false, error: err instanceof Error ? err.message : 'OAuth flow failed' }
      }
    },

    startChatGpt: async (connectionSlug) => {
      if (typeof connectionSlug !== 'string' || connectionSlug === '') {
        return { success: false, error: 'Invalid connection' }
      }
      return runLoopbackChatGptOAuth(loopbackDeps, connectionSlug, { signal: deps.signal })
    },

    // The server returns the auth URL without opening it; opening it here keeps it working for a
    // remote server. Claude OAuth is two-step: browser opens, the user pastes the code in the UI.
    startClaude: async () => {
      try {
        const result = await deps.invoke('onboarding:startClaudeOAuth')
        if (result.success && result.authUrl) {
          await openExternal(result.authUrl)
        }
        return result
      } catch (err) {
        return { success: false, error: err instanceof Error ? err.message : 'Claude OAuth failed' }
      }
    },
  }
}
