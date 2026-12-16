/**
 * Trust the operating system's certificate authorities in the main process, as Chromium (and so
 * the old renderer-side sockets) did.
 *
 * Node's default store is its bundled Mozilla list. A server whose certificate chains to a
 * private CA that is installed only in the OS (a company or home CA) would fail the TLS check of
 * a main-process `wss://` or `https://` connection. When this Node has the APIs
 * (`tls.getCACertificates('system')`, Node 22.15 / 23.9; `tls.setDefaultCACertificates`, Node 24.5),
 * the system roots are merged into the defaults. Otherwise nothing changes.
 */

import tls from 'node:tls'

export interface TlsCaApi {
  getCACertificates?: (type: 'default' | 'system' | 'bundled' | 'extra') => string[]
  setDefaultCACertificates?: (certs: string[]) => void
}

export type SystemCaResult =
  | { applied: true; added: number }
  | { applied: false; reason: 'unsupported' | 'no-system-certificates' | 'error'; error?: unknown }

export function mergeSystemCertificates(
  api: TlsCaApi = tls as unknown as TlsCaApi,
  log: { warn(message: string, ...context: unknown[]): void; info(message: string, ...context: unknown[]): void } = console,
): SystemCaResult {
  if (typeof api.getCACertificates !== 'function' || typeof api.setDefaultCACertificates !== 'function') {
    return { applied: false, reason: 'unsupported' }
  }
  try {
    const system = api.getCACertificates('system')
    if (!Array.isArray(system) || system.length === 0) {
      return { applied: false, reason: 'no-system-certificates' }
    }
    const defaults = api.getCACertificates('default')
    const merged = [...new Set([...defaults, ...system])]
    api.setDefaultCACertificates(merged)
    const added = merged.length - defaults.length
    log.info(`[tls] Trusting ${added} additional system certificate authorities`)
    return { applied: true, added }
  } catch (error) {
    log.warn('[tls] Could not merge the system certificate authorities; using the default store', error)
    return { applied: false, reason: 'error', error }
  }
}
