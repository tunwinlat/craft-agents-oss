/**
 * Server mode configuration — controls whether the Electron app
 * accepts remote connections from other machines.
 *
 * When enabled, the app binds to 0.0.0.0 on a fixed port instead of
 * localhost on a random port, allowing thin clients to connect.
 */

export interface ServerConfig {
  /** Whether remote server mode is active (bind 0.0.0.0 vs 127.0.0.1) */
  enabled: boolean
  /** Fixed port to listen on (default 9100) */
  port: number
  /** Path to PEM certificate file (enables TLS / wss://) */
  tlsCertPath?: string
  /** Path to PEM private key file (required when cert is set) */
  tlsKeyPath?: string
  /** Stable auth token for remote clients (auto-generated on first enable) */
  token?: string
}

export interface ServerStatus {
  /** Whether the server is currently running */
  running: boolean
  /** Current bind address */
  host: string
  /** Current port */
  port: number
  /** Whether TLS is active */
  tls: boolean
  /** Full connection URL (ws:// or wss://) */
  url: string
  /**
   * Whether the server has an auth token. The token itself is never part of the status:
   * it is shown to nobody but copied from the main process (`copyServerToken`), so renderer
   * JS can't read it.
   */
  hasToken: boolean
  /** Last 4 characters of the token, to tell tokens apart. Absent for a short (guessable) token. */
  tokenHint?: string
  /** Whether saved config differs from running config (restart needed) */
  needsRestart: boolean
  /** True when server is bound to a network address without TLS */
  insecureWarning: boolean
}

/** Minimum token length before any of it is shown as a hint. */
const MIN_TOKEN_LENGTH_FOR_HINT = 16

/** Last 4 characters of a token, or undefined when the token is too short to reveal any of it. */
export function tokenHintFor(token: string | undefined | null): string | undefined {
  return token && token.length >= MIN_TOKEN_LENGTH_FOR_HINT ? token.slice(-4) : undefined
}

/**
 * `ServerConfig` as the renderer sees it: no token, only whether one is saved. The token is
 * write-only from the renderer: `setServerConfig` accepts an explicit new one, and a save that
 * carries none keeps the stored one.
 */
export type PublicServerConfig = Omit<ServerConfig, 'token'> & { hasToken: boolean }

export function toPublicServerConfig(config: ServerConfig): PublicServerConfig {
  const { token, ...rest } = config
  return { ...rest, hasToken: !!token }
}

/**
 * The config to persist for a renderer save: only known fields are taken, and a save without a
 * token (the renderer never has it) keeps the stored one.
 */
export function mergeServerConfigForSave(incoming: ServerConfig, stored: ServerConfig): ServerConfig {
  const token = typeof incoming.token === 'string' && incoming.token !== '' ? incoming.token : stored.token
  const merged: ServerConfig = { enabled: incoming.enabled, port: incoming.port }
  if (incoming.tlsCertPath) merged.tlsCertPath = incoming.tlsCertPath
  if (incoming.tlsKeyPath) merged.tlsKeyPath = incoming.tlsKeyPath
  if (token) merged.token = token
  return merged
}

export const DEFAULT_SERVER_CONFIG: ServerConfig = {
  enabled: false,
  port: 9100,
}
