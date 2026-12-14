/**
 * Centralized product identity for Muskeg Hub (a fork of Craft Agents).
 *
 * Keep this module import-free: it is used by the Electron main process, the
 * headless server, the CLI and browser bundles.
 */

/** User-visible product name. */
export const PRODUCT_NAME = 'Muskeg Hub';

/**
 * Name the app used before the rebrand. Only for backward compatibility
 * (e.g. locating the old Electron userData folder); never show it as the product name.
 */
export const LEGACY_PRODUCT_NAME = 'Craft Agents';

/** Bundle identifier / Windows AppUserModelID. Must match `appId` in electron-builder.yml. */
export const APP_ID = 'ca.pocotech.muskeg-hub';

/** Project home: README, releases, docs for the fork. */
export const PROJECT_URL = 'https://github.com/tunwinlat/muskeg-hub';

/** Where users report problems. */
export const ISSUES_URL = `${PROJECT_URL}/issues`;

/** Primary custom URL scheme for deep links (`muskeghub://...`). */
export const DEEPLINK_SCHEME = 'muskeghub';

/**
 * Schemes from before the rebrand that the app still registers and parses, so
 * existing links (notes, skills, automations, bookmarks) keep working.
 */
export const LEGACY_DEEPLINK_SCHEMES: readonly string[] = ['craftagents'];

/**
 * Every scheme the app treats as its own, primary first: the configured scheme
 * (`CRAFT_DEEPLINK_SCHEME`, used by multi-instance dev builds), `muskeghub`,
 * then the legacy schemes. Lower-case, without `:`; duplicates removed.
 */
export function getAppDeepLinkSchemes(configuredScheme?: string | null): string[] {
  const schemes = [configuredScheme?.trim().toLowerCase(), DEEPLINK_SCHEME, ...LEGACY_DEEPLINK_SCHEMES];
  return [...new Set(schemes.filter((s): s is string => !!s))];
}

/** `CRAFT_DEEPLINK_SCHEME` when running under Node/Bun; undefined in browsers. */
export function getConfiguredDeepLinkScheme(): string | undefined {
  if (typeof process === 'undefined' || !process.env) return undefined;
  return process.env.CRAFT_DEEPLINK_SCHEME?.trim() || undefined;
}

/**
 * True when `protocol` (as returned by `new URL(...).protocol`, e.g. `muskeghub:`)
 * is one of the app's deep-link schemes.
 */
export function isAppDeepLinkProtocol(
  protocol: string,
  configuredScheme: string | null | undefined = getConfiguredDeepLinkScheme(),
): boolean {
  const scheme = protocol.toLowerCase().replace(/:$/, '');
  return getAppDeepLinkSchemes(configuredScheme).includes(scheme);
}

/** The deep-link scheme this process registers as primary and uses for links it builds. */
export function getPrimaryDeepLinkScheme(
  configuredScheme: string | null | undefined = getConfiguredDeepLinkScheme(),
): string {
  return getAppDeepLinkSchemes(configuredScheme)[0]!;
}

/**
 * Text logo for OAuth callback pages ("MUSKEG" in block letters).
 * The identifier keeps its upstream name to limit merge conflicts.
 */
export const CRAFT_LOGO = [
  '██   ██ ██   ██  ██████ ██   ██ ███████  ██████',
  '███ ███ ██   ██ ██      ██  ██  ██      ██     ',
  '███████ ██   ██  █████  █████   █████   ██  ███',
  '██ █ ██ ██   ██      ██ ██  ██  ██      ██   ██',
  '██   ██  █████  ██████  ██   ██ ███████  ██████',
] as const;

/** Logo as a single string for HTML templates */
export const CRAFT_LOGO_HTML = CRAFT_LOGO.map((line) => line.trimEnd()).join('\n');

/**
 * Session viewer base URL. Publishing/sharing still uses the upstream-operated
 * viewer (out of scope for the rebrand).
 */
export const VIEWER_URL = 'https://thecraftagents.com';
