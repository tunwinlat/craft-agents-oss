/**
 * Web UI session authentication.
 *
 * Cookie-based JWT session auth for the browser-served web UI.
 * - Login: verify password → issue signed JWT → set HttpOnly cookie
 * - Validation: check cookie on every HTTP request + WebSocket upgrade
 * - Rate limiting: per-client brute-force protection on /api/auth, plus a global failure cap
 */

import { hkdfSync } from 'node:crypto'
import { SignJWT, jwtVerify } from 'jose'

// ---------------------------------------------------------------------------
// Session signing secret
// ---------------------------------------------------------------------------

const SESSION_SECRET_HKDF_INFO = 'craft-agent/webui-session-jwt/v1'

/**
 * The secret that signs Web UI session cookies, distinct from the RPC bearer token: an explicit
 * secret when one is configured, otherwise one derived from the server token with HKDF-SHA256.
 * The derivation is one-way, so the signing key never doubles as a credential, and it is stable,
 * so sessions survive a restart for as long as the token is unchanged.
 */
export function deriveWebuiSessionSecret(serverToken: string, explicitSecret?: string): string {
  if (explicitSecret) return explicitSecret
  return Buffer.from(hkdfSync('sha256', serverToken, '', SESSION_SECRET_HKDF_INFO, 32)).toString('hex')
}

// ---------------------------------------------------------------------------
// JWT helpers (via jose library)
// ---------------------------------------------------------------------------

const JWT_EXPIRY_SECONDS = 86_400 // 24 hours

export interface JwtPayload {
  sub: string
  iat: number
  exp: number
}

export async function signJwt(payload: JwtPayload, secret: string): Promise<string> {
  const key = new TextEncoder().encode(secret)
  return new SignJWT({ sub: payload.sub } as Record<string, unknown>)
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt(payload.iat)
    .setExpirationTime(payload.exp)
    .sign(key)
}

export async function verifyJwt(token: string, secret: string): Promise<JwtPayload | null> {
  try {
    const key = new TextEncoder().encode(secret)
    const { payload } = await jwtVerify(token, key, { algorithms: ['HS256'] })
    return {
      sub: payload.sub as string,
      iat: payload.iat as number,
      exp: payload.exp as number,
    }
  } catch {
    return null
  }
}

export async function createSessionToken(secret: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000)
  return signJwt({ sub: 'webui', iat: now, exp: now + JWT_EXPIRY_SECONDS }, secret)
}

// ---------------------------------------------------------------------------
// Cookie helpers
// ---------------------------------------------------------------------------

const SESSION_COOKIE_NAME = 'craft_session'

export function buildSessionCookie(jwt: string, secure: boolean): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=${jwt}`,
    'HttpOnly',
    'SameSite=Strict',
    'Path=/',
    `Max-Age=${JWT_EXPIRY_SECONDS}`,
  ]
  if (secure) parts.push('Secure')
  return parts.join('; ')
}

export function buildLogoutCookie(secure = false): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'HttpOnly',
    'SameSite=Strict',
    'Path=/',
    'Max-Age=0',
  ]
  if (secure) parts.push('Secure')
  return parts.join('; ')
}

export function extractSessionCookie(cookieHeader: string | null): string | null {
  if (!cookieHeader) return null
  for (const pair of cookieHeader.split(';')) {
    const [name, ...rest] = pair.trim().split('=')
    if (name === SESSION_COOKIE_NAME) return rest.join('=')
  }
  return null
}

// ---------------------------------------------------------------------------
// Password verification (argon2id via Bun.password)
// ---------------------------------------------------------------------------

let hashedPassword: string | null = null

/**
 * Hash the login password at startup. Must be called before any auth requests.
 * The hash is stored in memory — the raw password is not retained.
 */
export async function initPasswordHash(plaintext: string): Promise<void> {
  hashedPassword = await Bun.password.hash(plaintext, { algorithm: 'argon2id' })
}

/**
 * Verify a user-supplied password against the pre-hashed password.
 * Uses Bun's built-in argon2id verification (constant-time).
 */
export async function verifyPassword(input: string): Promise<boolean> {
  if (!hashedPassword) return false
  return Bun.password.verify(input, hashedPassword)
}

// ---------------------------------------------------------------------------
// Rate limiter (per-IP + global, sliding window)
// ---------------------------------------------------------------------------

interface RateLimitEntry {
  attempts: number
  windowStart: number
}

export class RateLimiter {
  private entries = new Map<string, RateLimitEntry>()
  private readonly maxAttempts: number
  private readonly windowMs: number
  /**
   * Global cap on failed password checks per window, across all clients — a backstop against a
   * password guessed from many addresses. Only attempts that got past the per-client limit count,
   * so one client hammering the endpoint uses up its own budget, not everyone's: it takes
   * `maxGlobalFailures / maxAttempts` distinct clients to trip it.
   *
   * An allowed attempt reserves a slot synchronously in `check` (password verification is async,
   * so counting only afterwards would let any number of concurrent attempts through). The caller
   * must settle every reservation exactly once: `recordFailure` for a wrong password, `release`
   * for anything else (success, bad request, error).
   */
  private readonly maxGlobalFailures: number
  private globalFailures = 0
  private globalPending = 0
  private globalWindowStart = Date.now()

  constructor(maxAttempts = 5, windowMs = 60_000, maxGlobalFailures = 30) {
    this.maxAttempts = maxAttempts
    this.windowMs = windowMs
    this.maxGlobalFailures = maxGlobalFailures
  }

  private resetGlobalWindowIfExpired(now: number): void {
    if (now - this.globalWindowStart > this.windowMs) {
      // In-flight reservations carry over; they settle into the new window.
      this.globalFailures = 0
      this.globalWindowStart = now
    }
  }

  /**
   * Returns true, and reserves a global slot, if an attempt from `key` may proceed; false if
   * rate-limited (nothing reserved). Every call counts against `key`'s own budget.
   */
  check(key: string): boolean {
    const now = Date.now()
    this.resetGlobalWindowIfExpired(now)

    // Per-client limit first: a client over its own limit never reaches the shared budget.
    const entry = this.entries.get(key)
    if (!entry || now - entry.windowStart > this.windowMs) {
      this.entries.set(key, { attempts: 1, windowStart: now })
    } else {
      entry.attempts++
      if (entry.attempts > this.maxAttempts) return false
    }

    if (this.globalFailures + this.globalPending >= this.maxGlobalFailures) return false
    this.globalPending++
    return true
  }

  /** Settle a reservation from `check` as a failed password check. */
  recordFailure(): void {
    this.resetGlobalWindowIfExpired(Date.now())
    if (this.globalPending > 0) this.globalPending--
    this.globalFailures++
  }

  /** Settle a reservation from `check` without counting it (success, bad request, error). */
  release(): void {
    if (this.globalPending > 0) this.globalPending--
  }

  /** Periodic cleanup of stale entries (call on a timer). */
  cleanup(): void {
    const now = Date.now()
    for (const [ip, entry] of this.entries) {
      if (now - entry.windowStart > this.windowMs * 2) {
        this.entries.delete(ip)
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Session validator (used by both HTTP and WebSocket)
// ---------------------------------------------------------------------------

export async function validateSession(
  cookieHeader: string | null,
  secret: string,
): Promise<JwtPayload | null> {
  const token = extractSessionCookie(cookieHeader)
  if (!token) return null
  return verifyJwt(token, secret)
}
