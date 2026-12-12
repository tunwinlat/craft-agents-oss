import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

/**
 * Private sessions: a 6-digit PIN that unlocks a workspace's Private list in the app. It keeps
 * those chats out of sight (lists, search, counts, the agent's session listing); it is not
 * encryption — the session files on disk are unchanged.
 *
 * The PIN is stored as a salted scrypt hash in the workspace config. Wrong attempts are rate
 * limited in memory per workspace.
 */

export interface PrivateSessionsConfig {
  /** scrypt(pin, salt), hex */
  pinHash: string;
  /** hex */
  pinSalt: string;
  enabledAt: number;
}

export const PRIVATE_PIN_PATTERN = /^\d{6}$/;

export function isValidPrivatePin(pin: unknown): pin is string {
  return typeof pin === 'string' && PRIVATE_PIN_PATTERN.test(pin);
}

const KEY_LENGTH = 32;

export function hashPrivatePin(pin: string): PrivateSessionsConfig {
  if (!isValidPrivatePin(pin)) throw new Error('The PIN must be exactly 6 digits.');
  const salt = randomBytes(16);
  return {
    pinHash: scryptSync(pin, salt, KEY_LENGTH).toString('hex'),
    pinSalt: salt.toString('hex'),
    enabledAt: Date.now(),
  };
}

function matches(pin: string, config: PrivateSessionsConfig): boolean {
  if (!isValidPrivatePin(pin)) return false;
  const expected = Buffer.from(config.pinHash, 'hex');
  const actual = scryptSync(pin, Buffer.from(config.pinSalt, 'hex'), expected.length || KEY_LENGTH);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

/** Free attempts before a lockout; each lockout after that doubles, up to MAX_LOCK_MS. */
const FREE_ATTEMPTS = 5;
const BASE_LOCK_MS = 30_000;
const MAX_LOCK_MS = 15 * 60_000;

interface AttemptState { failures: number; lockedUntil: number }
const attempts = new Map<string, AttemptState>();

export type PinCheck = { ok: true } | { ok: false; retryAfterMs?: number; error: string };

/** Check a PIN for a workspace, with lockout after repeated wrong attempts. */
export function checkPrivatePin(workspaceKey: string, pin: string, config: PrivateSessionsConfig | undefined, now = Date.now()): PinCheck {
  if (!config) return { ok: false, error: 'Private sessions are not enabled for this workspace.' };
  const state = attempts.get(workspaceKey) ?? { failures: 0, lockedUntil: 0 };
  if (state.lockedUntil > now) {
    return { ok: false, retryAfterMs: state.lockedUntil - now, error: 'Too many wrong attempts. Try again later.' };
  }
  if (matches(pin, config)) {
    attempts.delete(workspaceKey);
    return { ok: true };
  }
  state.failures += 1;
  if (state.failures >= FREE_ATTEMPTS) {
    const lockMs = Math.min(MAX_LOCK_MS, BASE_LOCK_MS * 2 ** (state.failures - FREE_ATTEMPTS));
    state.lockedUntil = now + lockMs;
    attempts.set(workspaceKey, state);
    return { ok: false, retryAfterMs: lockMs, error: 'Too many wrong attempts. Try again later.' };
  }
  attempts.set(workspaceKey, state);
  return { ok: false, error: `Wrong PIN. ${FREE_ATTEMPTS - state.failures} attempt${FREE_ATTEMPTS - state.failures === 1 ? '' : 's'} left before a short lockout.` };
}

/** Tests only. */
export function resetPrivatePinAttempts(): void {
  attempts.clear();
}
