/**
 * Renderer Content-Security-Policy: dev-only loopback sources.
 *
 * The CSP `<meta>` tags in the renderer HTML files (index, crafty, browser-toolbar, browser-empty-state)
 * are the PRODUCTION policy: `connect-src 'self'` only (no loopback, no `wss:`/`https:`). The renderer does not open its own connections;
 * all RPC goes through the preload bridge to the main process, so a loopback allowance there would only
 * help a compromised renderer reach the local server directly (issue #124).
 *
 * The Vite dev server does need loopback (HMR WebSocket, optional React DevTools on :8097), so
 * this plugin adds those sources to the served HTML when running `vite dev` / `vite serve`.
 * `vite build` output is left exactly as written in the HTML files.
 */
import type { Plugin } from 'vite'

/** Loopback sources the Vite dev server needs for `connect-src` (HMR WebSocket, module fetches). */
export const DEV_CONNECT_SRC = [
  'http://localhost:*',
  'ws://localhost:*',
  'http://127.0.0.1:*',
  'ws://127.0.0.1:*',
]

/** React DevTools standalone server (dev only). */
export const DEV_SCRIPT_SRC = ['http://localhost:8097']

const CSP_META_RE = /(<meta\s+http-equiv="Content-Security-Policy"\s+content=")([^"]*)(")/i

function appendToDirective(policy: string, directive: string, sources: string[]): string {
  const parts = policy.split(';').map(p => p.trim()).filter(Boolean)
  let found = false
  const next = parts.map(part => {
    const [name] = part.split(/\s+/)
    if (name !== directive) return part
    found = true
    const existing = new Set(part.split(/\s+/).slice(1))
    const add = sources.filter(s => !existing.has(s))
    return add.length ? `${part} ${add.join(' ')}` : part
  })
  if (!found) next.push(`${directive} ${sources.join(' ')}`)
  return next.join('; ') + ';'
}

/** Add the dev-server loopback sources to a page's CSP `<meta>` tag. Pages without a CSP are unchanged. */
export function applyDevCsp(html: string): string {
  return html.replace(CSP_META_RE, (_m, open: string, policy: string, close: string) => {
    let next = appendToDirective(policy, 'connect-src', DEV_CONNECT_SRC)
    if (/(^|;)\s*script-src\s/.test(policy)) next = appendToDirective(next, 'script-src', DEV_SCRIPT_SRC)
    return `${open}${next}${close}`
  })
}

export function rendererDevCsp(): Plugin {
  let isServe = false
  return {
    name: 'muskeg-renderer-dev-csp',
    configResolved(config) {
      isServe = config.command === 'serve'
    },
    transformIndexHtml(html) {
      return isServe ? applyDevCsp(html) : html
    },
  }
}
