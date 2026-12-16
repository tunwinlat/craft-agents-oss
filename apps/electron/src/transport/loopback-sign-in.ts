/**
 * Desktop sign-in flows that receive the provider's redirect on a loopback listener:
 * source OAuth and ChatGPT. The Electron preload wires them to the WS client, the shell and
 * the callback server; tests pass fakes.
 *
 * The listener accepts only the callback carrying the state this flow sent (see
 * callback-server.ts), and the state the browser returned is what the server is given.
 */

import type { CallbackServer, CreateCallbackServerOptions } from '@craft-agent/shared/auth/callback-server'
import { CHATGPT_OAUTH_CONFIG } from '@craft-agent/shared/auth/chatgpt-oauth-config'
import {
  raceDeadline,
  waitForJoinedOAuthFlow,
  DEFAULT_OAUTH_FLOW_TTL_MS,
  SIGN_IN_RESTARTED,
  SIGN_IN_TIMED_OUT,
  type OAuthStartResult,
  type SourceOAuthArgs,
  type SourceOAuthResult,
} from './source-oauth'

export interface LoopbackSignInDeps {
  invoke: (channel: string, ...args: any[]) => Promise<any>
  openExternal: (url: string) => Promise<void>
  createCallbackServer: (options: CreateCallbackServerOptions) => Promise<CallbackServer>
}

// ── Source OAuth ─────────────────────────────────────────────────────────
// Multi-step orchestration: callback server (local) → oauth:start (server) →
// open browser → wait for callback → oauth:complete (server).
// Runs client-side because the callback server must receive the redirect.
// When another window or session is already signing in to the source, oauth:start
// joins that flow instead: no browser, just wait for it to end.
export async function runLoopbackSourceOAuth(
  deps: LoopbackSignInDeps,
  args: SourceOAuthArgs,
  signal: AbortSignal,
): Promise<SourceOAuthResult> {
  let callbackServer: CallbackServer | null = null
  let flowId: string | undefined
  let state: string | undefined

  try {
    // 1. Start local callback server to receive OAuth redirect. It accepts only a callback
    //    carrying this flow's state, once (set below, before the browser opens).
    callbackServer = await deps.createCallbackServer({ appType: 'electron', requireState: true })
    const callbackUrl = `${callbackServer.url}/callback`

    // 2. Ask server to prepare the flow (PKCE, auth URL, store in flow store), or join the live one
    const startResult: OAuthStartResult = await deps.invoke('oauth:start', {
      sourceSlug: args.sourceSlug,
      callbackUrl,
      sessionId: args.sessionId,
      authRequestId: args.authRequestId,
      joinLive: true,
      restart: args.restart,
    })
    const timeoutMs = startResult.expiresInMs ?? DEFAULT_OAUTH_FLOW_TTL_MS
    if (startResult.joined) {
      callbackServer.close()
      callbackServer = null
      if (signal.aborted) return SIGN_IN_RESTARTED
      return await waitForJoinedOAuthFlow(deps.invoke, startResult.flowId, { timeoutMs, signal })
    }
    flowId = startResult.flowId
    state = startResult.state
    callbackServer.expectState(state)
    // Restarted: end this flow (a no-op if the restart already replaced it) so nothing waits on
    // a flow whose callback server is gone
    const abandon = () => {
      deps.invoke('oauth:cancel', { flowId, state, error: SIGN_IN_RESTARTED.error }).catch(() => {})
      return SIGN_IN_RESTARTED
    }
    if (signal.aborted) return abandon()

    // 3. Open browser for user consent (local — must open on the user's machine, not remote server)
    await deps.openExternal(startResult.authUrl)

    // 4. Wait for OAuth provider to redirect to our callback server, but not past the flow's
    //    lifetime (the server forgets it then) or a restart
    const callback = await raceDeadline(callbackServer.promise, timeoutMs, signal)
    if (!callback) {
      if (signal.aborted) return abandon()
      await deps.invoke('oauth:cancel', { flowId, state, error: SIGN_IN_TIMED_OUT.error })
      return SIGN_IN_TIMED_OUT
    }

    // 5. Check for errors from the provider (the reason reaches clients that joined the flow).
    //    The callback server has already matched the returned state to this flow's.
    if (callback.query.error) {
      const error = callback.query.error_description || callback.query.error
      await deps.invoke('oauth:cancel', { flowId, state, error })
      return { success: false, error }
    }

    const code = callback.query.code
    if (!code) {
      const error = 'No authorization code received'
      await deps.invoke('oauth:cancel', { flowId, state, error })
      return { success: false, error }
    }

    // 6. Send code to server for token exchange + credential storage. Pass the state the
    //    browser returned so the server looks the flow up by it, not by what we remember.
    const result = await deps.invoke('oauth:complete', { flowId, code, state: callback.query.state })
    return { success: result.success, error: result.error, email: result.email }
  } catch (err) {
    const error = err instanceof Error ? err.message : 'OAuth flow failed'
    // Clean up server-side flow on error
    if (flowId && state) {
      deps.invoke('oauth:cancel', { flowId, state, error }).catch(() => {})
    }
    return { success: false, error }
  } finally {
    callbackServer?.close()
  }
}

// ── ChatGPT OAuth ────────────────────────────────────────────────────────
// Same shape as source OAuth: callback server (port 1455) → chatgpt:startOAuth →
// browser → callback → chatgpt:completeOAuth.
export async function runLoopbackChatGptOAuth(
  deps: LoopbackSignInDeps,
  connectionSlug: string,
  opts: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<{ success: boolean; error?: string }> {
  let callbackServer: CallbackServer | null = null
  let flowId: string | undefined
  let state: string | undefined

  try {
    // 1. Start callback server on ChatGPT's fixed port with /auth/callback path
    callbackServer = await deps.createCallbackServer({
      appType: 'electron',
      port: CHATGPT_OAUTH_CONFIG.CALLBACK_PORT,
      callbackPaths: ['/auth/callback'],
      requireState: true,
    })

    // 2. Ask server to prepare the flow (PKCE, auth URL, store pending flow)
    const startResult = await deps.invoke('chatgpt:startOAuth', connectionSlug)
    flowId = startResult.flowId
    state = startResult.state
    callbackServer.expectState(startResult.state)

    // 3. Open browser for user consent
    await deps.openExternal(startResult.authUrl)

    // 4. Wait for OpenAI to redirect to our callback server, but not past the flow's lifetime
    //    (the server forgets it then); the listener on the fixed port closes in `finally`
    // `opts.signal` aborts when the window that started this sign-in goes away: the listener on
    // the fixed port must not outlive it, or the next attempt finds the port taken
    const callback = await raceDeadline(callbackServer.promise, opts.timeoutMs ?? DEFAULT_OAUTH_FLOW_TTL_MS, opts.signal)
    if (!callback) {
      await deps.invoke('chatgpt:cancelOAuth', { state })
      return opts.signal?.aborted ? SIGN_IN_RESTARTED : SIGN_IN_TIMED_OUT
    }

    // 5. Check for errors from the provider
    if (callback.query.error) {
      const error = callback.query.error_description || callback.query.error
      await deps.invoke('chatgpt:cancelOAuth', { state })
      return { success: false, error }
    }

    const code = callback.query.code
    if (!code) {
      await deps.invoke('chatgpt:cancelOAuth', { state })
      return { success: false, error: 'No authorization code received' }
    }

    // 6. Send code to server for token exchange + credential storage (state checked by the
    //    callback server; forward the returned value)
    const result = await deps.invoke('chatgpt:completeOAuth', { flowId, code, state: callback.query.state })
    return { success: result.success, error: result.error }
  } catch (err) {
    if (state) {
      deps.invoke('chatgpt:cancelOAuth', { state }).catch(() => {})
    }
    return {
      success: false,
      error: err instanceof Error ? err.message : 'ChatGPT OAuth flow failed',
    }
  } finally {
    callbackServer?.close()
  }
}
