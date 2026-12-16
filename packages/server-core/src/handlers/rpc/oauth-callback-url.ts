import { isLoopbackCallbackUrl } from '@craft-agent/shared/auth'
import { webOAuthNotConfiguredMessage } from '../../webui/oauth-redirect'

/**
 * Choose the callback URL oauth:start hands to the credential manager, i.e. where the
 * provider sends the authorization code.
 *
 * - No URL (legacy `callbackPort` clients): unchanged.
 * - Desktop (bearer-token connection): its loopback callback server,
 *   `http://{localhost|127.0.0.1|[::1]}:{port}/callback`, used as-is. It only reaches the user's
 *   own machine. Refused from a Web UI (session-cookie) connection, which has no such listener.
 * - Anything else (the Web UI): replaced by the server's configured public callback URL
 *   (`CRAFT_WEBUI_PUBLIC_URL` + `/api/oauth/callback`). The client's value, `Host` and
 *   `X-Forwarded-*` never choose it. Without that setting the sign-in is refused with the
 *   exact redirect URI to register.
 */
export function resolveOAuthCallbackUrl(
  requestedCallbackUrl: string | undefined,
  configuredWebCallbackUrl: string | undefined,
  opts: { fromBrowser?: boolean } = {},
): string | undefined {
  if (requestedCallbackUrl === undefined) return undefined
  if (isLoopbackCallbackUrl(requestedCallbackUrl)) {
    // Only the desktop app runs a loopback listener. A Web UI (cookie) connection never
    // has one, so a loopback callback from it is refused rather than honored.
    if (opts.fromBrowser) throw new Error('Invalid OAuth callback URL: a Web UI sign-in cannot use a loopback callback')
    return requestedCallbackUrl
  }
  if (!configuredWebCallbackUrl) throw new Error(webOAuthNotConfiguredMessage(requestedCallbackUrl))
  return configuredWebCallbackUrl
}
