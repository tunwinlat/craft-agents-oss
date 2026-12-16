/**
 * Desktop source sign-in uses the local loopback callback directly as the
 * provider-facing redirect_uri (#66): no third-party relay, no relay state envelope.
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';

import { OAUTH_RELAY_CALLBACK_URL, isOAuthRelayState } from '../../auth/oauth-relay.ts';
import { isLoopbackCallbackUrl, loopbackRedirectUri } from '../../auth/oauth-redirect.ts';
import { SourceCredentialManager } from '../credential-manager.ts';
import type { LoadedSource, FolderSourceConfig } from '../types.ts';

const LOOPBACK = 'http://localhost:6477/callback';

function source(config: Partial<FolderSourceConfig>): LoadedSource {
  return {
    config: {
      id: 'test-id',
      slug: 'test-source',
      name: 'Test Source',
      type: 'api',
      enabled: true,
      ...config,
    } as FolderSourceConfig,
    guide: null,
    folderPath: '/tmp/test/sources/test-source',
    workspaceRootPath: '/tmp/test',
    workspaceId: 'test-workspace',
  };
}

const SOURCES: Record<string, LoadedSource> = {
  google: source({
    provider: 'google',
    api: {
      baseUrl: 'https://gmail.googleapis.com/',
      authType: 'bearer',
      googleService: 'gmail',
      googleOAuthClientId: 'test-client-id.apps.googleusercontent.com',
      googleOAuthClientSecret: 'test-client-secret',
    },
  } as Partial<FolderSourceConfig>),
  microsoft: source({
    provider: 'microsoft',
    api: {
      baseUrl: 'https://graph.microsoft.com/v1.0/',
      authType: 'oauth',
      microsoftService: 'outlook',
      microsoftOAuthClientId: '11111111-2222-4333-8444-555555555555',
    },
  } as Partial<FolderSourceConfig>),
  'generic (static config)': source({
    api: {
      baseUrl: 'https://api.example.com/',
      authType: 'oauth',
      oauth: {
        authorizationUrl: 'https://auth.example.com/authorize',
        tokenUrl: 'https://auth.example.com/token',
        clientId: 'generic-client',
      },
    },
  } as Partial<FolderSourceConfig>),
  'generic (discovery)': source({
    api: { baseUrl: 'https://example.com/api', authType: 'oauth' },
  } as Partial<FolderSourceConfig>),
  mcp: source({
    type: 'mcp',
    mcp: { transport: 'http', url: 'https://example.com/mcp' },
  } as Partial<FolderSourceConfig>),
};

let registrations: Array<{ redirect_uris: string[] }>;
const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

beforeEach(() => {
  registrations = [];
  globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith('/.well-known/oauth-authorization-server')) {
      return Response.json({
        authorization_endpoint: 'https://example.com/oauth/authorize',
        token_endpoint: 'https://example.com/oauth/token',
        registration_endpoint: 'https://example.com/oauth/register',
      });
    }
    if (url === 'https://example.com/oauth/register') {
      registrations.push(JSON.parse(String(init?.body)));
      return Response.json({ client_id: 'dcr-client' });
    }
    return new Response('Not Found', { status: 404 });
  }) as unknown as typeof fetch;
});

describe('desktop OAuth redirect selection (loopback, no relay)', () => {
  const credManager = new SourceCredentialManager();

  // Literal 127.0.0.1 where any loopback URI is accepted; `localhost` where users register exactly that
  const EXPECTED_HOST: Record<string, string> = {
    google: '127.0.0.1',
    microsoft: 'localhost',
    'generic (static config)': 'localhost',
    'generic (discovery)': '127.0.0.1',
    mcp: '127.0.0.1',
  };

  for (const callbackUrl of [LOOPBACK, 'http://127.0.0.1:6478/callback', 'http://[::1]:6479/callback']) {
    for (const [name, src] of Object.entries(SOURCES)) {
      const port = new URL(callbackUrl).port;
      const expected = `http://${EXPECTED_HOST[name]}:${port}/callback`;
      it(`${name}: ${callbackUrl} becomes the redirect_uri ${expected}`, async () => {
        const result = await credManager.prepareOAuth(src, { callbackUrl });

        expect(result.redirectUri).toBe(expected);
        const authUrl = new URL(result.authUrl);
        expect(authUrl.searchParams.get('redirect_uri')).toBe(expected);
        // The provider gets our own state, not a relay envelope carrying a return target
        expect(authUrl.searchParams.get('state')).toBe(result.state);
        expect(isOAuthRelayState(authUrl.searchParams.get('state')!)).toBe(false);
        // PKCE is always on
        expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
        expect(result.codeVerifier).toBeTruthy();
      });
    }
  }

  it('MCP dynamic client registration registers the loopback redirect, not the relay', async () => {
    await credManager.prepareOAuth(SOURCES.mcp!, { callbackUrl: LOOPBACK });
    expect(registrations).toEqual([expect.objectContaining({ redirect_uris: ['http://127.0.0.1:6477/callback'] })]);
  });

  it('never chooses the relay for a desktop flow, whatever the provider', async () => {
    for (const src of Object.values(SOURCES)) {
      const result = await credManager.prepareOAuth(src, { callbackUrl: LOOPBACK });
      expect(result.redirectUri).not.toBe(OAUTH_RELAY_CALLBACK_URL);
      expect(result.authUrl).not.toContain(encodeURIComponent(OAUTH_RELAY_CALLBACK_URL));
      expect(new URL(result.authUrl).hostname).not.toBe(new URL(OAUTH_RELAY_CALLBACK_URL).hostname);
    }
    for (const reg of registrations) {
      expect(reg.redirect_uris).not.toContain(OAUTH_RELAY_CALLBACK_URL);
    }
  });

  it('callbackPort-only flows keep the plain localhost redirect', async () => {
    const result = await credManager.prepareOAuth(SOURCES.google!, { callbackPort: 6490 });
    expect(result.redirectUri).toBe('http://localhost:6490/callback');
  });
});

describe('isLoopbackCallbackUrl', () => {
  it('accepts the URLs the desktop callback server produces', () => {
    expect(isLoopbackCallbackUrl('http://localhost:6477/callback')).toBe(true);
    expect(isLoopbackCallbackUrl('http://127.0.0.1:6477/callback')).toBe(true);
    expect(isLoopbackCallbackUrl('http://[::1]:6477/callback')).toBe(true);
  });

  it('refuses non-loopback and look-alike URLs', () => {
    for (const value of [
      undefined,
      '',
      'not a url',
      'https://webui.example.com/api/oauth/callback',
      'https://localhost:6477/callback',
      'http://localhost/callback', // no explicit port
      'http://localhost.example.com:6477/callback',
      'http://localhost@example.com:6477/callback',
      'http://user:pass@localhost:6477/callback',
      'http://192.168.1.1:6477/callback',
      'http://0.0.0.0:6477/callback',
      'http://localhost:6477/callback?next=https://example.com',
      'http://localhost:6477/callback#frag',
      'http://localhost:6477/other',
      'http://localhost:6477/oauth/callback',
      'http://127.0.0.1.evil.example:80/callback',
      'https://evil.example/cb',
      'javascript://localhost:6477/callback',
      OAUTH_RELAY_CALLBACK_URL,
    ]) {
      expect(isLoopbackCallbackUrl(value)).toBe(false);
    }
  });
});

describe('loopbackRedirectUri', () => {
  it('keeps the port and path and swaps only the host', () => {
    expect(loopbackRedirectUri('http://localhost:6481/callback', '127.0.0.1')).toBe('http://127.0.0.1:6481/callback');
    expect(loopbackRedirectUri('http://[::1]:6481/callback', 'localhost')).toBe('http://localhost:6481/callback');
  });
});
