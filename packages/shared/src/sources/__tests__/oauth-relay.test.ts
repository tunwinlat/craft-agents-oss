import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';

import { OAUTH_RELAY_CALLBACK_URL, isOAuthRelayState } from '../../auth/oauth-relay.ts';
import { SourceCredentialManager } from '../credential-manager.ts';
import type { LoadedSource, FolderSourceConfig } from '../types.ts';

function createApiSource(overrides: Partial<FolderSourceConfig> = {}): LoadedSource {
  return {
    config: {
      id: 'test-id',
      slug: 'gmail-test',
      name: 'Gmail Test',
      type: 'api',
      provider: 'google',
      enabled: true,
      api: {
        baseUrl: 'https://gmail.googleapis.com/',
        authType: 'bearer',
        googleService: 'gmail',
        googleOAuthClientId: 'test-client-id',
        googleOAuthClientSecret: 'test-client-secret',
      },
      ...overrides,
    } as FolderSourceConfig,
    guide: null,
    folderPath: '/tmp/test/sources/gmail-test',
    workspaceRootPath: '/tmp/test',
    workspaceId: 'test-workspace',
  };
}

function createMcpSource(overrides: Partial<FolderSourceConfig> = {}): LoadedSource {
  return {
    config: {
      id: 'test-mcp-id',
      slug: 'mcp-test',
      name: 'MCP Test',
      type: 'mcp',
      enabled: true,
      mcp: {
        transport: 'http',
        url: 'https://example.com/mcp',
      },
      ...overrides,
    } as FolderSourceConfig,
    guide: null,
    folderPath: '/tmp/test/sources/mcp-test',
    workspaceRootPath: '/tmp/test',
    workspaceId: 'test-workspace',
  };
}

describe('SourceCredentialManager.prepareOAuth redirect URI (no relay)', () => {
  const credManager = new SourceCredentialManager();
  const realFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  beforeEach(() => {
    globalThis.fetch = mock((input: string | URL | Request) => {
      const url = typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
      if (url === 'https://example.com/.well-known/oauth-authorization-server') {
        return Promise.resolve(Response.json({
          authorization_endpoint: 'https://example.com/oauth/authorize',
          token_endpoint: 'https://example.com/oauth/token',
        }));
      }
      return Promise.resolve(new Response('Not Found', { status: 404 }));
    }) as unknown as typeof fetch;
  });

  it('uses the Web UI callback directly for Google flows (no relay, no envelope)', async () => {
    const result = await credManager.prepareOAuth(createApiSource(), {
      callbackUrl: 'https://webui.example.com/api/oauth/callback',
    });

    expect(result.redirectUri).toBe('https://webui.example.com/api/oauth/callback');
    const authUrl = new URL(result.authUrl);
    expect(authUrl.searchParams.get('redirect_uri')).toBe('https://webui.example.com/api/oauth/callback');
    expect(authUrl.searchParams.get('state')).toBe(result.state);
    expect(isOAuthRelayState(result.state)).toBe(false);
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
  });

  it('does not use the relay for desktop Google flows (loopback callbackUrl)', async () => {
    const result = await credManager.prepareOAuth(createApiSource(), {
      callbackUrl: 'http://localhost:6477/callback',
    });

    expect(result.redirectUri).toBe('http://127.0.0.1:6477/callback');

    const authUrl = new URL(result.authUrl);
    expect(authUrl.searchParams.get('redirect_uri')).toBe('http://127.0.0.1:6477/callback');
    expect(authUrl.searchParams.get('state')).toBe(result.state);
    expect(isOAuthRelayState(result.state)).toBe(false);
  });

  it('uses the Web UI callback directly for MCP flows', async () => {
    const result = await credManager.prepareOAuth(createMcpSource(), {
      callbackUrl: 'https://webui.example.com/api/oauth/callback',
    });

    expect(result.redirectUri).toBe('https://webui.example.com/api/oauth/callback');
    const authUrl = new URL(result.authUrl);
    expect(authUrl.origin + authUrl.pathname).toBe('https://example.com/oauth/authorize');
    expect(authUrl.searchParams.get('redirect_uri')).toBe('https://webui.example.com/api/oauth/callback');
    expect(authUrl.searchParams.get('state')).toBe(result.state);
  });

  it('ignores the deprecated oauthRelay: false (never relayed anyway)', async () => {
    const result = await credManager.prepareOAuth(
      createMcpSource({ mcp: { transport: 'http', url: 'https://example.com/mcp', oauthRelay: false } }),
      { callbackUrl: 'http://localhost:6477/callback' },
    );

    expect(result.redirectUri).toBe('http://127.0.0.1:6477/callback');

    const authUrl = new URL(result.authUrl);
    expect(authUrl.searchParams.get('redirect_uri')).toBe('http://127.0.0.1:6477/callback');
    expect(authUrl.searchParams.get('state')).toBe(result.state);
  });

  it('signs Microsoft sources in with their own app registration on the Web UI callback', async () => {
    const clientId = '11111111-2222-4333-8444-555555555555';
    const source = createApiSource({
      slug: 'outlook-test',
      provider: 'microsoft',
      api: {
        baseUrl: 'https://graph.microsoft.com/v1.0/',
        authType: 'oauth',
        microsoftService: 'outlook',
        microsoftOAuthClientId: clientId,
        microsoftTenantId: 'contoso.onmicrosoft.com',
      },
    });

    const result = await credManager.prepareOAuth(source, {
      callbackUrl: 'https://webui.example.com/api/oauth/callback',
    });

    expect(result).toMatchObject({
      provider: 'microsoft',
      clientId,
      tokenEndpoint: 'https://login.microsoftonline.com/contoso.onmicrosoft.com/oauth2/v2.0/token',
      redirectUri: 'https://webui.example.com/api/oauth/callback',
    });

    const authUrl = new URL(result.authUrl);
    expect(authUrl.origin + authUrl.pathname)
      .toBe('https://login.microsoftonline.com/contoso.onmicrosoft.com/oauth2/v2.0/authorize');
    expect(authUrl.searchParams.get('client_id')).toBe(clientId);
    expect(authUrl.searchParams.get('redirect_uri')).toBe('https://webui.example.com/api/oauth/callback');
    expect(authUrl.searchParams.get('state')).toBe(result.state);
  });

  it('passes mcp.scopes through to the authorization URL', async () => {
    const result = await credManager.prepareOAuth(
      createMcpSource({ mcp: { transport: 'http', url: 'https://example.com/mcp', scopes: ['app:read', 'app:write'] } }),
      { callbackUrl: 'http://localhost:6477/callback' },
    );

    expect(new URL(result.authUrl).searchParams.get('scope')).toBe('app:read app:write');
  });

  it('refuses callback URLs that are neither https, http on localhost, nor the desktop loopback', async () => {
    for (const callbackUrl of [
      'http://webui.example.com/api/oauth/callback',
      'http://192.168.1.1:9100/api/oauth/callback',
      'https://user:pass@webui.example.com/api/oauth/callback',
      'javascript:alert(1)',
      'not a url',
    ]) {
      await expect(credManager.prepareOAuth(createApiSource(), { callbackUrl })).rejects.toThrow('OAuth callback URL must be');
    }
  });

  it('accepts a plain-http Web UI callback on localhost (local development)', async () => {
    const result = await credManager.prepareOAuth(createApiSource(), {
      callbackUrl: 'http://localhost:9100/api/oauth/callback',
    });
    expect(result.redirectUri).toBe('http://localhost:9100/api/oauth/callback');
  });

  it('never chooses the relay for a non-Slack Web UI flow', async () => {
    for (const source of [createApiSource(), createMcpSource()]) {
      const result = await credManager.prepareOAuth(source, { callbackUrl: 'https://webui.example.com/api/oauth/callback' });
      expect(result.redirectUri).not.toBe(OAUTH_RELAY_CALLBACK_URL);
      expect(result.authUrl).not.toContain(encodeURIComponent(OAUTH_RELAY_CALLBACK_URL));
    }
  });
});
