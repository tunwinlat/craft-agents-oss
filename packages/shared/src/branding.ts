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
 * Schemes from before the rebrand that the app still parses when a link reaches it
 * internally (old session content, in-app links), so existing links keep working.
 * Never registered with the OS: `craftagents` belongs to upstream Craft Agents.
 */
export const LEGACY_DEEPLINK_SCHEMES: readonly string[] = ['craftagents'];

/**
 * Schemes a `CRAFT_DEEPLINK_SCHEME` override may never take: web, file and script
 * schemes the app must not register or treat as its own, and the legacy schemes,
 * which belong to upstream Craft Agents.
 */
const RESERVED_DEEPLINK_SCHEMES: ReadonlySet<string> = new Set([
  'http', 'https', 'file', 'javascript', 'data', 'blob', 'about', 'mailto', 'tel', 'ftp',
  'ws', 'wss', 'chrome', 'chrome-extension', 'devtools', 'view-source', 'filesystem', 'app',
  ...LEGACY_DEEPLINK_SCHEMES,
]);

/**
 * The `CRAFT_DEEPLINK_SCHEME` override, normalised (trimmed, lower-case, no `:` or `://`),
 * or undefined when it is empty, malformed or a reserved scheme such as `https`.
 */
export function normalizeConfiguredDeepLinkScheme(configuredScheme?: string | null): string | undefined {
  const scheme = configuredScheme?.trim().toLowerCase().replace(/:(\/\/)?$/, '');
  if (!scheme || !/^[a-z][a-z0-9+.-]{2,}$/.test(scheme)) return undefined;
  if (RESERVED_DEEPLINK_SCHEMES.has(scheme)) return undefined;
  return scheme;
}

/**
 * Every scheme the app treats as its own, primary first: the configured scheme
 * (`CRAFT_DEEPLINK_SCHEME`, used by multi-instance dev builds; ignored when invalid
 * or reserved), `muskeghub`, then the legacy schemes. Lower-case, without `:`;
 * duplicates removed.
 */
export function getAppDeepLinkSchemes(configuredScheme?: string | null): string[] {
  const schemes = [normalizeConfiguredDeepLinkScheme(configuredScheme), DEEPLINK_SCHEME, ...LEGACY_DEEPLINK_SCHEMES];
  return [...new Set(schemes.filter((s): s is string => !!s))];
}

/** `CRAFT_DEEPLINK_SCHEME` when running under Node/Bun and valid; undefined in browsers. */
export function getConfiguredDeepLinkScheme(): string | undefined {
  if (typeof process === 'undefined' || !process.env) return undefined;
  return normalizeConfiguredDeepLinkScheme(process.env.CRAFT_DEEPLINK_SCHEME);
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
