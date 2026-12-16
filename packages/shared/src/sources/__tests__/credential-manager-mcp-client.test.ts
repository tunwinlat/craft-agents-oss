/**
 * An MCP OAuth refresh token can be bound to the client_id it was issued to. The credential
 * manager refreshes with the client id stored at authorization time: the registered one for
 * dynamic client registration, `craft-agent` for fallback sign-ins made before the rename, and
 * `muskeg-hub` for fallback sign-ins made since. A credential that stores no id is never
 * refreshed: the token endpoint is rediscovered on every refresh, so a guessed id would send the
 * refresh token to whatever endpoint the MCP URL advertises now. The source needs re-auth instead.
 */

import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { SourceCredentialManager } from '../credential-manager.ts';
import { getCredentialManager } from '../../credentials/index.ts';
import type { LoadedSource } from '../types.ts';
import type { StoredCredential } from '../../credentials/types.ts';

const MCP_URL = 'https://mcp.example.com/mcp';
const TOKEN_URL = 'https://mcp.example.com/oauth/token';

function mcpSource(): LoadedSource {
  return {
    config: {
      id: 'mcp-id',
      name: 'Example MCP',
      slug: 'example-mcp',
      enabled: true,
      provider: 'example',
      type: 'mcp',
      isAuthenticated: true,
      mcp: { url: MCP_URL, authType: 'oauth' },
    },
    guide: null,
    folderPath: '/mock/ws-1/sources/example-mcp',
    workspaceRootPath: '/mock/ws-1',
    workspaceId: 'ws-1',
  } as LoadedSource;
}

const realFetch = globalThis.fetch;
let tokenRequests: URLSearchParams[] = [];
const restores: Array<() => void> = [];

/** `refreshStatus` is what the token endpoint answers with. */
function setUp(stored: StoredCredential, refreshStatus = 200) {
  const credManager = new SourceCredentialManager();
  const saved: StoredCredential[] = [];
  const reauth: string[] = [];
  const get = spyOn(getCredentialManager(), 'get').mockResolvedValue(stored);
  const save = spyOn(credManager, 'save').mockImplementation(async (_source, credential) => {
    saved.push(credential);
  });
  const mark = spyOn(credManager, 'markSourceNeedsReauth').mockImplementation((_source, reason) => {
    reauth.push(reason ?? '');
  });
  restores.push(() => { get.mockRestore(); save.mockRestore(); mark.mockRestore(); });

  tokenRequests = [];
  globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url === TOKEN_URL) {
      tokenRequests.push(new URLSearchParams(typeof init?.body === 'string' ? init.body : ''));
      return refreshStatus === 200
        ? Response.json({ access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 })
        : new Response('{"error":"invalid_client"}', { status: refreshStatus });
    }
    if (url === 'https://mcp.example.com/.well-known/oauth-authorization-server') {
      return Response.json({
        authorization_endpoint: 'https://mcp.example.com/oauth/authorize',
        token_endpoint: TOKEN_URL,
      });
    }
    return new Response('Not Found', { status: 404 });
  }) as unknown as typeof fetch;

  return { credManager, saved, reauth };
}

afterEach(() => {
  globalThis.fetch = realFetch;
  while (restores.length) restores.pop()!();
});

describe('MCP OAuth refresh uses the client id the credential was issued to', () => {
  it('refreshes a fallback credential from before the rename with the stored craft-agent id', async () => {
    const { credManager, saved } = setUp({ value: 'access-1', refreshToken: 'refresh-1', expiresAt: 0, clientId: 'craft-agent' });

    expect(await credManager.refresh(mcpSource())).toBe('access-2');
    expect(tokenRequests).toHaveLength(1);
    expect(tokenRequests[0]!.get('client_id')).toBe('craft-agent');
    expect(saved[0]).toMatchObject({ value: 'access-2', clientId: 'craft-agent' });
  });

  it('refreshes a new fallback credential with the stored muskeg-hub id', async () => {
    const { credManager, saved } = setUp({ value: 'access-1', refreshToken: 'refresh-1', expiresAt: 0, clientId: 'muskeg-hub' });

    expect(await credManager.refresh(mcpSource())).toBe('access-2');
    expect(tokenRequests[0]!.get('client_id')).toBe('muskeg-hub');
    expect(saved[0]).toMatchObject({ clientId: 'muskeg-hub' });
  });

  it('refreshes a dynamically registered credential with its registered id, never a fallback id', async () => {
    const { credManager } = setUp({ value: 'access-1', refreshToken: 'refresh-1', expiresAt: 0, clientId: 'dcr-issued-client' });

    expect(await credManager.refresh(mcpSource())).toBe('access-2');
    expect(tokenRequests[0]!.get('client_id')).toBe('dcr-issued-client');
  });

  it('does not refresh a credential that stores no client id: no token request, one needs-reauth', async () => {
    const { credManager, saved, reauth } = setUp({ value: 'access-1', refreshToken: 'refresh-1', expiresAt: 0 });

    expect(await credManager.refresh(mcpSource())).toBeNull();
    expect(tokenRequests).toHaveLength(0);
    expect(saved).toHaveLength(0);
    expect(reauth).toEqual(['Missing clientId for token refresh']);
  });

  it('treats an empty client id like a missing one', async () => {
    const { credManager, reauth } = setUp({ value: 'access-1', refreshToken: 'refresh-1', expiresAt: 0, clientId: '' });

    expect(await credManager.refresh(mcpSource())).toBeNull();
    expect(tokenRequests).toHaveLength(0);
    expect(reauth).toHaveLength(1);
  });

  it('marks the source signed out once when the server rejects the stored id', async () => {
    const { credManager, saved, reauth } = setUp({ value: 'access-1', refreshToken: 'refresh-1', expiresAt: 0, clientId: 'craft-agent' }, 401);

    expect(await credManager.refresh(mcpSource())).toBeNull();
    expect(tokenRequests).toHaveLength(1);
    expect(tokenRequests[0]!.get('client_id')).toBe('craft-agent');
    expect(saved).toHaveLength(0);
    expect(reauth).toHaveLength(1);
  });

  it('does not refresh without a refresh token', async () => {
    const { credManager } = setUp({ value: 'access-1', expiresAt: 0, clientId: 'muskeg-hub' });

    expect(await credManager.refresh(mcpSource())).toBeNull();
    expect(tokenRequests).toHaveLength(0);
  });
});
