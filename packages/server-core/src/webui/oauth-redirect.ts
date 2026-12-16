/**
 * Web UI source OAuth: the redirect URI is the server's own callback route on its configured
 * public origin (`CRAFT_WEBUI_PUBLIC_URL`, alias `MUSKEG_WEBUI_PUBLIC_URL`), which the user
 * registers in their OAuth app. No third-party relay (#68).
 *
 * The origin comes from server configuration only. The callback URL a client sends to
 * oauth:start, and the request's Host / X-Forwarded-* headers, never choose where a provider
 * sends an authorization code; desktop loopback callbacks (`http://localhost:{port}/callback`)
 * are the one client-chosen redirect, because they only reach the user's own machine.
 */

import { normalizeOrigin } from '../transport/origin'

/** Path of the server's OAuth callback route (`createWebuiHandler`). */
export const WEB_OAUTH_CALLBACK_PATH = '/api/oauth/callback'

/** Environment variable naming the Web UI's public origin. */
export const WEBUI_PUBLIC_URL_ENV = 'CRAFT_WEBUI_PUBLIC_URL'

const PLACEHOLDER_ORIGIN = 'https://webui.example.com'

function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]'
}

/**
 * Parse the configured public Web UI origin. Accepts `https://host[:port]` (a trailing slash is
 * ignored); plain `http` only for loopback hosts (local development). Returns undefined when
 * unset; throws with a readable message on anything else so a typo fails at startup.
 */
export function parseWebuiPublicUrl(value: string | null | undefined): string | undefined {
  if (value == null || value.trim() === '') return undefined
  const trimmed = value.trim().replace(/\/$/, '')
  if (trimmed.includes('*')) {
    throw new Error(`"${value}" contains a wildcard; give the one public origin`)
  }
  const origin = normalizeOrigin(trimmed)
  if (!origin) {
    throw new Error(`"${value}" is not an origin (expected https://host[:port], no path)`)
  }
  const url = new URL(origin)
  if (url.protocol !== 'https:' && !isLoopbackHost(url.hostname)) {
    throw new Error(`"${value}" must use https:// (OAuth providers send authorization codes to it)`)
  }
  return origin
}

/** The redirect URI to register for a Web UI served from `publicOrigin`. */
export function webOAuthCallbackUrl(publicOrigin: string): string {
  return `${publicOrigin}${WEB_OAUTH_CALLBACK_PATH}`
}

/**
 * The error shown when a Web UI sign-in starts but no public origin is configured. Names the
 * exact redirect URI to register. `requestedCallbackUrl` (what the browser sent) is used only to
 * fill in the example; it never becomes a redirect URI.
 */
export function webOAuthNotConfiguredMessage(requestedCallbackUrl?: string): string {
  let origin = PLACEHOLDER_ORIGIN
  try {
    const guess = requestedCallbackUrl ? normalizeOrigin(new URL(requestedCallbackUrl).origin) : null
    if (guess && guess.startsWith('https://')) origin = guess
  } catch {
    // Keep the placeholder
  }
  return (
    `Web UI sign-in needs the server's public HTTPS address. Set ${WEBUI_PUBLIC_URL_ENV} ` +
    `(or MUSKEG_WEBUI_PUBLIC_URL) to ${origin} on the server, restart it, and register ` +
    `${webOAuthCallbackUrl(origin)} as a redirect URI in this source's OAuth app.`
  )
}
