import { isLoopbackCallbackUrl } from '@craft-agent/shared/auth'

/**
 * Check the callback URL a client sends to oauth:start before it reaches a provider.
 *
 * - No URL (legacy `callbackPort` clients): unchanged.
 * - Desktop: only its loopback callback server, `http://{localhost|127.0.0.1|[::1]}:{port}/callback`.
 * - Web UI: an `https://` callback, still relayed until #68 replaces it with server config.
 * Anything else is refused, so a client cannot point a provider (or MCP dynamic client
 * registration) at another host.
 */
export function resolveOAuthCallbackUrl(requestedCallbackUrl: string | undefined): string | undefined {
  if (requestedCallbackUrl === undefined) return undefined
  if (isLoopbackCallbackUrl(requestedCallbackUrl)) return requestedCallbackUrl
  if (isHttpsUrl(requestedCallbackUrl)) return requestedCallbackUrl
  throw new Error('Invalid OAuth callback URL: expected http://localhost:{port}/callback')
}

function isHttpsUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password
  } catch {
    return false
  }
}
