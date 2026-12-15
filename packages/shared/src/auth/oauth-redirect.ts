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

/**
 * True when `value` is a loopback callback URL as built by the desktop callback
 * server: plain `http`, a loopback host, an explicit port, no credentials,
 * query or fragment. Anything else (HTTPS origins, LAN hosts, `localhost.example.com`)
 * is not loopback.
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
    url.username === '' &&
    url.password === '' &&
    url.search === '' &&
    url.hash === ''
  );
}
