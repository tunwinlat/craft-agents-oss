/**
 * Sharing opt-in: destinations, stored settings and the server-side gate.
 *
 * Every upload path (session share/update, page publish/republish/password)
 * calls `assertSharingAllowed` with the base URL it is about to use, so the
 * refusal does not depend on the UI. Revoking a session share and
 * unpublishing a page are never gated: turning sharing off must not strand a
 * public copy.
 *
 * Destinations default to the upstream Craft Agents services and can be
 * overridden at runtime (CRAFT_* or MUSKEG_* env on the server process):
 *   - CRAFT_SESSION_SHARE_URL    session viewer base (API at `{base}/s/api`)
 *   - CRAFT_PAGES_SHARE_API_URL  Pages publication API base
 */

import { VIEWER_URL } from '../branding.ts';
import { loadStoredConfig, saveConfig } from '../config/storage.ts';
import { isPagesSharingEnabled } from '../feature-flags.ts';
import {
  SHARE_KINDS,
  SharingError,
  applySharingChange,
  buildShareDestination,
  evaluateShareKind,
  normalizeSharingSettings,
  shareHostOf,
  sharingRefusalCode,
  sharingRefusalMessage,
  type ShareDestination,
  type ShareKind,
  type ShareKindStatus,
  type SharingStatus,
  type StoredSharingSettings,
} from './policy.ts';

export * from './policy.ts';

export const SESSION_SHARE_URL_ENV = 'CRAFT_SESSION_SHARE_URL';
export const PAGES_SHARE_API_URL_ENV = 'CRAFT_PAGES_SHARE_API_URL';

/** Built-in session viewer base (upstream); API at `{base}/s/api` */
export const DEFAULT_SESSION_SHARE_BASE_URL = VIEWER_URL;

/** Built-in publication API base (the upstream agents-router forwards /p/* to the Pages Worker) */
export const DEFAULT_PAGES_SHARE_API_BASE_URL = `${VIEWER_URL}/p/api`;

type Env = Record<string, string | undefined>;

function processEnv(): Env {
  return typeof process !== 'undefined' && process.env ? process.env : {};
}

/** Session viewer base URL: the override when set, else the upstream viewer */
export function resolveSessionShareBaseUrl(env: Env = processEnv()): string {
  return (env[SESSION_SHARE_URL_ENV]?.trim() || VIEWER_URL).replace(/\/+$/, '');
}

/** Pages publication API base URL: the override when set, else the upstream service */
export function resolvePagesShareBaseUrl(env: Env = processEnv()): string {
  return (env[PAGES_SHARE_API_URL_ENV]?.trim() || DEFAULT_PAGES_SHARE_API_BASE_URL).replace(/\/+$/, '');
}

export function getShareDestination(kind: ShareKind, env: Env = processEnv()): ShareDestination {
  return buildShareDestination(kind, kind === 'session' ? resolveSessionShareBaseUrl(env) : resolvePagesShareBaseUrl(env));
}

/** Pages can also be switched off by the operator (CRAFT_FEATURE_PAGES_SHARING=0) */
function isKindAvailable(kind: ShareKind): boolean {
  return kind === 'pages' ? isPagesSharingEnabled() : true;
}

/**
 * Hosts that requests about an existing share (revoke, unpublish, update) may
 * go to: the built-in default, the current destination, and every host the
 * user confirmed for this kind (from config.json, which the agent can't edit).
 */
export function existingShareAllowedHosts(kind: ShareKind): string[] {
  const entry = loadSharingSettings()[kind];
  const hosts = [
    shareHostOf(kind === 'session' ? DEFAULT_SESSION_SHARE_BASE_URL : DEFAULT_PAGES_SHARE_API_BASE_URL),
    getShareDestination(kind).host,
    entry?.consentedHost ?? null,
    ...(entry?.knownHosts ?? []),
  ];
  return [...new Set(hosts.filter((h): h is string => !!h))];
}

export function loadSharingSettings(): StoredSharingSettings {
  return normalizeSharingSettings(loadStoredConfig()?.sharing);
}

/**
 * Status of one kind. `baseUrl` is the URL the caller is about to upload to;
 * it defaults to the configured destination.
 */
export function getShareKindStatus(kind: ShareKind, baseUrl?: string): ShareKindStatus {
  const destination = baseUrl ? buildShareDestination(kind, baseUrl) : getShareDestination(kind);
  return evaluateShareKind(kind, loadSharingSettings(), destination, isKindAvailable(kind));
}

export function getSharingStatus(): SharingStatus {
  const stored = loadSharingSettings();
  const status = {} as SharingStatus;
  for (const kind of SHARE_KINDS) {
    status[kind] = evaluateShareKind(kind, stored, getShareDestination(kind), isKindAvailable(kind));
  }
  return status;
}

/**
 * Turn a kind on or off. Turning it on needs the destination host the user
 * confirmed; it must match the current destination.
 */
export function setSharingEnabled(kind: ShareKind, enabled: boolean, acknowledgedHost?: string): SharingStatus {
  if (!SHARE_KINDS.includes(kind)) throw new Error(`Unknown sharing kind: ${String(kind)}`);
  const config = loadStoredConfig();
  if (!config) throw new Error('App configuration is not initialized');
  config.sharing = applySharingChange(
    config.sharing,
    kind,
    enabled === true,
    acknowledgedHost,
    getShareDestination(kind),
    isKindAvailable(kind),
    Date.now(),
  );
  saveConfig(config);
  return getSharingStatus();
}

/**
 * Throw a SharingError unless uploads of this kind to `baseUrl` are allowed.
 * Call it before any request that sends content.
 */
export function assertSharingAllowed(kind: ShareKind, baseUrl?: string): void {
  const status = getShareKindStatus(kind, baseUrl);
  if (status.enabled) return;
  throw new SharingError(sharingRefusalCode(status), sharingRefusalMessage(status));
}
