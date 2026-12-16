/**
 * Sharing opt-in policy (browser-safe: no Node imports).
 *
 * Session sharing and Pages publishing upload content to a remote service.
 * Out of the box that service is operated by the upstream Craft Agents
 * project, not by Muskeg Hub, so both are OFF until the user turns them on in
 * Settings. Turning one on records the destination host the user confirmed
 * (`consentedHost`). An upload is allowed only while the kind is enabled AND
 * the configured destination host still equals the confirmed one: if the
 * destination changes (build or runtime override), the user is asked again.
 *
 * Stored in `config.json` under `sharing`. There was no stored setting before
 * this policy existed, so every install starts with sharing off.
 */

export const SHARE_KINDS = ['session', 'pages'] as const;
export type ShareKind = (typeof SHARE_KINDS)[number];

/** Host of the upstream Craft Agents viewer and Pages services */
export const UPSTREAM_SHARE_HOST = 'thecraftagents.com';

export interface StoredShareKindSettings {
  enabled?: boolean;
  /** Destination host the user confirmed when turning this kind on */
  consentedHost?: string;
  /** When the user confirmed (ms since epoch) */
  consentedAt?: number;
  /**
   * Every host the user has confirmed for this kind, kept when sharing is
   * turned off. Only used to decide where revoke / unpublish may be sent for
   * links shared earlier; uploads need the current `consentedHost`.
   */
  knownHosts?: string[];
}

/** Cap on remembered hosts per kind */
const MAX_KNOWN_HOSTS = 20;

export type StoredSharingSettings = Partial<Record<ShareKind, StoredShareKindSettings>>;

export interface ShareDestination {
  kind: ShareKind;
  /** Upload API base URL, or null when the configured URL is invalid */
  baseUrl: string | null;
  /** Host shown to the user and recorded on consent (null when invalid) */
  host: string | null;
}

export type SharingBlockReason = 'unavailable' | 'disabled' | 'consent-required';

export interface ShareKindStatus {
  kind: ShareKind;
  /** Uploads for this kind are allowed right now */
  enabled: boolean;
  /** The feature can be turned on (destination valid, not switched off by the operator) */
  available: boolean;
  /** Destination host uploads go to (null when unavailable) */
  host: string | null;
  /** The destination is the upstream Craft Agents service */
  isUpstream: boolean;
  /** Why uploads are refused (absent when enabled) */
  reason?: SharingBlockReason;
}

export type SharingStatus = Record<ShareKind, ShareKindStatus>;

export type SharingErrorCode =
  | 'SHARING_DISABLED'
  | 'SHARING_UNAVAILABLE'
  | 'SHARING_CONSENT_REQUIRED'
  | 'SHARING_CONSENT_MISMATCH';

/**
 * Refusal raised by the server before any upload. The code travels as a
 * "SHARING_X: " message prefix so it survives the RPC transport.
 */
export class SharingError extends Error {
  constructor(public readonly code: SharingErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'SharingError';
  }
}

/** True when an error (or its message, after the RPC hop) is a sharing refusal */
export function isSharingRefusal(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return /SHARING_(DISABLED|UNAVAILABLE|CONSENT_REQUIRED|CONSENT_MISMATCH)\b/.test(message);
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';
}

/**
 * Validate a destination base URL: https anywhere, plain http only on
 * loopback (local Worker development); no credentials, query or fragment
 * (paths are appended to it). Returns the URL without trailing slashes, or
 * null when it is not acceptable.
 */
export function normalizeShareBaseUrl(raw: string | undefined | null): string | null {
  const value = raw?.trim();
  if (!value) return null;
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) return null;
  if (parsed.search || parsed.hash || /[?#]/.test(value)) return null;
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname))) {
    return null;
  }
  return value.replace(/\/+$/, '');
}

export function shareHostOf(baseUrl: string | null): string | null {
  if (!baseUrl) return null;
  try {
    return new URL(baseUrl).host.toLowerCase() || null;
  } catch {
    return null;
  }
}

export function buildShareDestination(kind: ShareKind, rawBaseUrl: string | undefined | null): ShareDestination {
  const baseUrl = normalizeShareBaseUrl(rawBaseUrl);
  return { kind, baseUrl, host: shareHostOf(baseUrl) };
}

export type ExistingShareTarget =
  | {
      ok: true;
      /** Base URL to send revoke / unpublish / update requests to */
      baseUrl: string;
      /** Shared before upload URLs were recorded (1.0.1): the built-in default is used */
      legacy: boolean;
      /**
       * For legacy records: the public link's host matches the default
       * service, so a 404 from it really means "already gone". Always true
       * when the upload URL was recorded.
       */
      trusted: boolean;
    }
  | { ok: false };

/**
 * Where requests about an existing share go: the base URL recorded when it
 * was uploaded, never the currently configured destination (an operator may
 * have changed or broken it since, and the share id or management token must
 * not be sent elsewhere). Records from before URLs were recorded use the
 * built-in default. A recorded URL that no longer validates is refused.
 *
 * The recorded URL may sit in a file the agent can edit, so it is accepted
 * only when its host is in `allowedHosts` (the built-in default, the current
 * destination, or a host the user confirmed; see `existingShareAllowedHosts`).
 */
export function resolveExistingShareTarget(
  recordedBaseUrl: string | undefined,
  defaultBaseUrl: string,
  publicLinkUrl: string | undefined,
  allowedHosts: readonly string[],
): ExistingShareTarget {
  if (recordedBaseUrl !== undefined && recordedBaseUrl !== '') {
    const baseUrl = normalizeShareBaseUrl(recordedBaseUrl);
    const host = shareHostOf(baseUrl);
    if (!baseUrl || !host || !allowedHosts.includes(host)) return { ok: false };
    return { ok: true, baseUrl, legacy: false, trusted: true };
  }
  const baseUrl = normalizeShareBaseUrl(defaultBaseUrl);
  if (!baseUrl) return { ok: false };
  const linkHost = publicLinkUrl ? shareHostOf(publicLinkUrl) : null;
  return { ok: true, baseUrl, legacy: true, trusted: !publicLinkUrl || linkHost === shareHostOf(baseUrl) };
}

/** Drop anything that is not a well-formed per-kind entry */
export function normalizeSharingSettings(raw: unknown): StoredSharingSettings {
  if (!raw || typeof raw !== 'object') return {};
  const result: StoredSharingSettings = {};
  for (const kind of SHARE_KINDS) {
    const entry = (raw as Record<string, unknown>)[kind];
    if (!entry || typeof entry !== 'object') continue;
    const { enabled, consentedHost, consentedAt, knownHosts } = entry as Record<string, unknown>;
    const clean: StoredShareKindSettings = { enabled: enabled === true };
    if (typeof consentedHost === 'string' && consentedHost.trim()) clean.consentedHost = consentedHost.trim().toLowerCase();
    if (typeof consentedAt === 'number' && Number.isFinite(consentedAt)) clean.consentedAt = consentedAt;
    if (Array.isArray(knownHosts)) {
      const hosts = [...new Set(knownHosts.filter((h): h is string => typeof h === 'string' && !!h.trim()).map(h => h.trim().toLowerCase()))];
      if (hosts.length) clean.knownHosts = hosts.slice(-MAX_KNOWN_HOSTS);
    }
    result[kind] = clean;
  }
  return result;
}

export function evaluateShareKind(
  kind: ShareKind,
  stored: StoredSharingSettings | undefined,
  destination: ShareDestination,
  featureAvailable: boolean,
): ShareKindStatus {
  const host = destination.host;
  const base = { kind, host, isUpstream: host === UPSTREAM_SHARE_HOST };
  if (!featureAvailable || !host || !destination.baseUrl) {
    return { ...base, enabled: false, available: false, reason: 'unavailable' };
  }
  const entry = normalizeSharingSettings(stored)[kind];
  if (!entry?.enabled) return { ...base, enabled: false, available: true, reason: 'disabled' };
  if (entry.consentedHost !== host) return { ...base, enabled: false, available: true, reason: 'consent-required' };
  return { ...base, enabled: true, available: true };
}

/**
 * Apply a Settings change. Turning a kind on requires `acknowledgedHost` to
 * equal the current destination host: the client must have shown that host
 * to the user. Turning it off also forgets the confirmation, so turning it on
 * again asks again.
 */
export function applySharingChange(
  stored: StoredSharingSettings | undefined,
  kind: ShareKind,
  enabled: boolean,
  acknowledgedHost: string | undefined,
  destination: ShareDestination,
  featureAvailable: boolean,
  now: number,
): StoredSharingSettings {
  const next = normalizeSharingSettings(stored);
  const knownHosts = next[kind]?.knownHosts ?? [];
  if (!enabled) {
    next[kind] = knownHosts.length ? { enabled: false, knownHosts } : { enabled: false };
    return next;
  }
  if (!featureAvailable || !destination.host) {
    throw new SharingError('SHARING_UNAVAILABLE', `${kind === 'session' ? 'Session sharing' : 'Page publishing'} is not available in this build.`);
  }
  if (acknowledgedHost?.trim().toLowerCase() !== destination.host) {
    throw new SharingError(
      'SHARING_CONSENT_MISMATCH',
      `Confirm the upload destination (${destination.host}) before turning this on.`,
    );
  }
  next[kind] = {
    enabled: true,
    consentedHost: destination.host,
    consentedAt: now,
    knownHosts: [...knownHosts.filter(h => h !== destination.host), destination.host].slice(-MAX_KNOWN_HOSTS),
  };
  return next;
}

/** Refusal code for a kind that is not enabled */
export function sharingRefusalCode(status: ShareKindStatus): Exclude<SharingErrorCode, 'SHARING_CONSENT_MISMATCH'> {
  if (status.reason === 'unavailable') return 'SHARING_UNAVAILABLE';
  if (status.reason === 'consent-required') return 'SHARING_CONSENT_REQUIRED';
  return 'SHARING_DISABLED';
}

/** Message used when an upload is refused because the kind is not enabled */
export function sharingRefusalMessage(status: ShareKindStatus): string {
  const what = status.kind === 'session' ? 'Session sharing' : 'Page publishing';
  switch (status.reason) {
    case 'unavailable':
      return `${what} is not available in this build.`;
    case 'consent-required':
      return `${what} now uploads to ${status.host}. Turn it on again in Settings → App → Sharing to confirm the new destination.`;
    default:
      return `${what} is turned off. Turn it on in Settings → App → Sharing.`;
  }
}
