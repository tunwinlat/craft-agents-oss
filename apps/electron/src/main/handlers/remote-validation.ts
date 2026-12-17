/**
 * Argument validation shared by every main-process operation that connects to a remote server on
 * the renderer's behalf (`remote-server-ops.ts`, the `remote:testConnection` handler).
 */

export const MAX_URL_LENGTH = 2048
export const MAX_TOKEN_LENGTH = 4096

const ALLOWED_SCHEMES = new Set(['ws:', 'wss:'])

export class RemoteOpError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RemoteOpError'
  }
}

export function requireString(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string') throw new RemoteOpError(`${field} must be a string`)
  if (value.length === 0) throw new RemoteOpError(`${field} is required`)
  if (value.length > max) throw new RemoteOpError(`${field} is too long`)
  return value
}

/**
 * Accepts only `ws:` / `wss:` URLs with a host, no embedded credentials and no fragment.
 * Returns the canonical form (`URL.href`), which is what gets connected to.
 */
export function validateRemoteUrl(value: unknown): string {
  const raw = requireString(value, 'url', MAX_URL_LENGTH)
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new RemoteOpError('url is not a valid URL')
  }
  if (!ALLOWED_SCHEMES.has(parsed.protocol)) throw new RemoteOpError('url must use ws:// or wss://')
  if (parsed.username !== '' || parsed.password !== '') throw new RemoteOpError('url must not contain credentials')
  if (parsed.hostname === '') throw new RemoteOpError('url has no host')
  if (parsed.hash !== '' || raw.includes('#')) throw new RemoteOpError('url must not contain a fragment')
  return parsed.href
}

export function validateToken(value: unknown): string {
  return requireString(value, 'token', MAX_TOKEN_LENGTH)
}
