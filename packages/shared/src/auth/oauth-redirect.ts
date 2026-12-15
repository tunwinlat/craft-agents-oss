/**
 * Redirect URI helpers for source OAuth.
 *
 * The desktop app receives the provider redirect on a local callback server
 * (`http://localhost:{port}/callback`, see callback-server.ts). That URI is used
 * directly as the provider-facing redirect_uri: Google desktop clients, Microsoft
 * "Mobile and desktop applications" registrations and MCP dynamic client
 * registration all accept loopback redirects, so no third-party relay is needed.
 */

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Path the desktop callback server receives source sign-ins on. */
export const LOOPBACK_CALLBACK_PATH = '/callback';

/**
 * True when `value` is a loopback callback URL as built by the desktop callback
 * server: plain `http`, a loopback host, an explicit port, path `/callback`, no
 * credentials, query or fragment. Anything else (HTTPS origins, LAN hosts,
 * `localhost.example.com`, other paths) is not loopback.
 */
export function isLoopbackCallbackUrl(value: string | undefined): value is string {
  if (!value) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return (
    url.protocol === 'http:' &&
    LOOPBACK_HOSTNAMES.has(url.hostname) &&
    url.port !== '' &&
    url.pathname === LOOPBACK_CALLBACK_PATH &&
    url.username === '' &&
    url.password === '' &&
    url.search === '' &&
    url.hash === ''
  );
}

/**
 * The loopback redirect URI to send to a provider, on the host it expects: the literal
 * `127.0.0.1` (RFC 8252 §7.3) by default, or `localhost` where registrations name it
 * (Microsoft Entra only accepts `http://localhost` in its portal). The desktop listener
 * holds the port on both 127.0.0.1 and ::1, so either host reaches it.
 */
export function loopbackRedirectUri(callbackUrl: string, host: '127.0.0.1' | 'localhost'): string {
  const url = new URL(callbackUrl);
  return `http://${host}:${url.port}${url.pathname}`;
}
