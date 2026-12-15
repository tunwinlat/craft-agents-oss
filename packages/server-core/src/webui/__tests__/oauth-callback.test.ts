import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { CALLBACK_PAGE_HEADERS, OAUTH_RELAY_CALLBACK_URL, OAuthFlowStore, createPendingFlow } from '@craft-agent/shared/auth';
import { createWebuiHandler } from '../http-server';

const TEMP_DIRS: string[] = [];
const STORES: OAuthFlowStore[] = [];
const WEB_CALLBACK = 'https://webui.example.com/api/oauth/callback';

function createTestWebuiDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'craft-webui-oauth-test-'));
  TEMP_DIRS.push(dir);
  writeFileSync(join(dir, 'login.html'), '<!doctype html><html><body>login</body></html>');
  writeFileSync(join(dir, 'index.html'), '<!doctype html><html><body>app</body></html>');
  return dir;
}

function createFlow(state: string, overrides: { redirectUri?: string; provider?: 'google' | 'slack' } = {}) {
  return createPendingFlow({
    flowId: `flow-${state}`,
    state,
    codeVerifier: 'verifier',
    redirectUri: overrides.redirectUri ?? WEB_CALLBACK,
    source: {} as any,
    clientId: 'test-client-id',
    clientSecret: 'test-client-secret',
    tokenEndpoint: 'https://oauth2.googleapis.com/token',
    provider: overrides.provider ?? 'google',
    ownerClientId: 'client-1',
    workspaceId: 'workspace-1',
    sourceSlug: 'gmail',
    sessionId: 'session-1',
    authRequestId: 'auth-1',
  });
}

/** A Web UI handler with this server's configured callback (unless `oauthCallbackUrl: undefined`). */
function setup(opts: { oauthCallbackUrl?: string | null } = {}) {
  const flowStore = new OAuthFlowStore();
  STORES.push(flowStore);
  const exchanges: unknown[] = [];
  const fanOuts: unknown[][] = [];
  const warnings: string[] = [];

  const handler = createWebuiHandler({
    webuiDir: createTestWebuiDir(),
    secret: 'test-secret',
    password: 'test-password',
    wsProtocol: 'wss',
    wsPort: 9100,
    getHealthCheck: () => ({ status: 'ok' }),
    logger: { info: () => {}, warn: (msg: string) => warnings.push(msg), error: () => {}, debug: () => {} } as any,
    oauthCallbackUrl: opts.oauthCallbackUrl === null ? undefined : (opts.oauthCallbackUrl ?? WEB_CALLBACK),
  });
  handler.setOAuthCallbackDeps({
    flowStore,
    credManager: {
      exchangeAndStore: async (...args: unknown[]) => { exchanges.push(args); return { success: true, email: 'user@example.com' }; },
    },
    sessionManager: {
      completeAuthRequest: async () => {},
      completeAuthRequestsForSource: (...args) => { fanOuts.push(args); return ['session-1']; },
    },
    pushSourcesChanged: () => {},
  });

  const get = (query: string, headers: Record<string, string> = {}) =>
    handler.fetch(new Request(`http://127.0.0.1/api/oauth/callback?${query}`, { headers }));
  return { flowStore, handler, exchanges, fanOuts, warnings, get };
}

/** The headers every callback page carries (#86): strict CSP, nosniff, no-store, no-referrer. */
function expectCallbackPageHeaders(response: Response) {
  for (const [name, value] of Object.entries(CALLBACK_PAGE_HEADERS)) {
    expect(response.headers.get(name)).toBe(value);
  }
  expect(response.headers.get('content-security-policy')).toContain("default-src 'none'");
  expect(response.headers.get('content-security-policy')).not.toMatch(/script-src[^;]*unsafe-inline/);
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.get('referrer-policy')).toBe('no-referrer');
}

afterEach(() => {
  while (TEMP_DIRS.length > 0) rmSync(TEMP_DIRS.pop()!, { recursive: true, force: true });
  while (STORES.length > 0) STORES.pop()!.dispose();
});

describe('WebUI /api/oauth/callback (direct provider redirect)', () => {
  it('completes a flow started for this server\'s callback', async () => {
    const { flowStore, handler, fanOuts, exchanges, get } = setup();
    const flow = createFlow('state-123');
    flowStore.store(flow);
    try {
      const response = await get('code=auth-code-123&state=state-123');

      expect(response.status).toBe(200);
      expect(await response.text()).toContain('Authorization Successful');
      expect(exchanges).toHaveLength(1);
      // The token exchange uses the flow's own redirect URI and server-held PKCE verifier
      expect((exchanges[0] as unknown[])[2]).toMatchObject({ code: 'auth-code-123', codeVerifier: 'verifier', redirectUri: WEB_CALLBACK });
      expect(flowStore.getByState('state-123')).toBeNull();
      // Every session waiting on the source in the workspace is answered, not only the card's
      expect(fanOuts).toEqual([[
        'workspace-1', 'gmail', { email: 'user@example.com' }, [{ sessionId: 'session-1', authRequestId: 'auth-1' }],
      ]]);
      expect(flowStore.getStatus(flow.flowId, 'workspace-1')).toEqual({
        live: false,
        outcome: { success: true, error: undefined, email: 'user@example.com' },
      });
    } finally {
      handler.dispose();
    }
  });

  it('spoofed Host / X-Forwarded-* headers change nothing', async () => {
    const { flowStore, handler, exchanges, get } = setup();
    flowStore.store(createFlow('state-host'));
    try {
      const response = await get('code=c&state=state-host', {
        host: 'evil.example',
        'x-forwarded-host': 'evil.example',
        'x-forwarded-proto': 'http',
        forwarded: 'host=evil.example;proto=http',
      });
      expect(response.status).toBe(200);
      expect((exchanges[0] as unknown[])[2]).toMatchObject({ redirectUri: WEB_CALLBACK });
    } finally {
      handler.dispose();
    }
  });

  it('refuses an unknown state with 400 and exchanges nothing', async () => {
    const { flowStore, handler, exchanges, get } = setup();
    flowStore.store(createFlow('state-real'));
    try {
      const response = await get('code=c&state=state-forged');
      expect(response.status).toBe(400);
      expect(await response.text()).toContain('Authorization Failed');
      expect(exchanges).toHaveLength(0);
      // The real flow is untouched
      expect(flowStore.getByState('state-real')).not.toBeNull();
    } finally {
      handler.dispose();
    }
  });

  it('refuses a replayed state', async () => {
    const { flowStore, handler, exchanges, get } = setup();
    flowStore.store(createFlow('state-once'));
    try {
      expect((await get('code=c1&state=state-once')).status).toBe(200);
      const replay = await get('code=c2&state=state-once');
      expect(replay.status).toBe(400);
      expect(exchanges).toHaveLength(1);
    } finally {
      handler.dispose();
    }
  });

  it('refuses an expired state', async () => {
    const { flowStore, handler, exchanges, get } = setup();
    const flow = createFlow('state-old');
    flow.expiresAt = Date.now() - 1;
    flowStore.store(flow);
    try {
      expect((await get('code=c&state=state-old')).status).toBe(400);
      expect(exchanges).toHaveLength(0);
    } finally {
      handler.dispose();
    }
  });

  it('refuses a flow started for another redirect (desktop loopback) and leaves it alone', async () => {
    const { flowStore, handler, exchanges, get } = setup();
    flowStore.store(createFlow('state-desktop', { redirectUri: 'http://127.0.0.1:6477/callback' }));
    flowStore.store(createFlow('state-relayed', { redirectUri: OAUTH_RELAY_CALLBACK_URL }));
    try {
      expect((await get('code=c&state=state-desktop')).status).toBe(400);
      expect((await get('code=c&state=state-relayed')).status).toBe(400);
      expect((await get('error=access_denied&state=state-desktop')).status).toBe(200);
      expect(exchanges).toHaveLength(0);
      expect(flowStore.getByState('state-desktop')).not.toBeNull();
      expect(flowStore.getByState('state-relayed')).not.toBeNull();
    } finally {
      handler.dispose();
    }
  });

  it('completes nothing when the server has no public Web UI origin', async () => {
    const { flowStore, handler, exchanges, get } = setup({ oauthCallbackUrl: null });
    flowStore.store(createFlow('state-x'));
    try {
      expect((await get('code=c&state=state-x')).status).toBe(400);
      expect(exchanges).toHaveLength(0);
    } finally {
      handler.dispose();
    }
  });

  it('refuses Slack flows through the legacy relay (#70): nothing is exchanged and the flow is left alone', async () => {
    const { flowStore, handler, exchanges, get } = setup();
    flowStore.store(createFlow('state-slack-relay', { redirectUri: OAUTH_RELAY_CALLBACK_URL, provider: 'slack' }));
    try {
      expect((await get('code=c&state=state-slack-relay')).status).toBe(400);
      expect(exchanges).toHaveLength(0);
      expect(flowStore.getByState('state-slack-relay')).not.toBeNull();
    } finally {
      handler.dispose();
    }
  });

  it('completes Slack flows started for this callback (#70)', async () => {
    const { flowStore, handler, exchanges, get } = setup();
    flowStore.store(createFlow('state-slack', { provider: 'slack' }));
    try {
      expect((await get('code=c&state=state-slack')).status).toBe(200);
      expect(exchanges).toHaveLength(1);
    } finally {
      handler.dispose();
    }
  });

  it('ends the flow on a provider error and logs only a sanitized error code', async () => {
    const { flowStore, handler, warnings, get } = setup();
    const flow = createFlow('state-err');
    flowStore.store(flow);
    try {
      const response = await get(
        `error=${encodeURIComponent('access_denied\r\nFAKE LOG LINE')}&error_description=User%20denied%0D%0Ainjected&state=state-err`,
      );

      expect(response.status).toBe(200);
      expect(await response.text()).toContain('Authorization Failed');
      expect(flowStore.getByState('state-err')).toBeNull();
      // Clients that joined the flow learn why it ended
      expect(flowStore.getStatus(flow.flowId, 'workspace-1')).toMatchObject({ live: false, outcome: { success: false } });
      expect(warnings.join('\n')).not.toMatch(/[\r\n]FAKE|injected|User denied/);
      expect(warnings.some(w => w.includes('access_denied'))).toBe(true);
    } finally {
      handler.dispose();
    }
  });

  it('a forged provider error with an unknown state cancels nothing', async () => {
    const { flowStore, handler, get } = setup();
    flowStore.store(createFlow('state-live'));
    try {
      await get('error=access_denied&state=state-guess');
      expect(flowStore.getByState('state-live')).not.toBeNull();
    } finally {
      handler.dispose();
    }
  });

  it('escapes an attacker-supplied error and serves the page with CSP and nosniff', async () => {
    const { handler, get } = setup();
    try {
      for (const payload of ['<img src=x onerror=alert(1)>', '</script><script>alert(1)</script>', '"\'><svg onload=alert(1)>']) {
        for (const param of ['error', 'error_description']) {
          const query = param === 'error'
            ? `error=${encodeURIComponent(payload)}`
            : `error=access_denied&error_description=${encodeURIComponent(payload)}`;
          const response = await get(query);
          const body = await response.text();
          expect(body).not.toContain(payload);
          expect(body).not.toMatch(/<(img|svg)\b/i);
          expectCallbackPageHeaders(response);
        }
      }

      // The missing-code page gets the same headers
      const missing = await get('');
      expect(missing.status).toBe(400);
      expectCallbackPageHeaders(missing);
    } finally {
      handler.dispose();
    }
  });

  it('serves the 400 refused page with the callback page security headers', async () => {
    const { flowStore, handler, get } = setup();
    flowStore.store(createFlow('state-desktop-h', { redirectUri: 'http://127.0.0.1:6477/callback' }));
    try {
      for (const query of ['code=c&state=state-unknown', 'code=c&state=state-desktop-h']) {
        const refused = await get(query);
        expect(refused.status).toBe(400);
        expect(await refused.text()).toContain('unknown or has expired');
        expectCallbackPageHeaders(refused);
      }
    } finally {
      handler.dispose();
    }
  });

  it('logs a provider error on one line: the sanitized code only, never the description', async () => {
    const { handler, warnings, get } = setup();
    try {
      const forged = encodeURIComponent('denied\r\n[webui] forged line');
      await get(`error=access_denied&error_description=${forged}`);
      const line = warnings.find((w) => w.includes('OAuth callback error'));
      expect(line).toBe('[webui] OAuth callback error: access_denied');
    } finally {
      handler.dispose();
    }
  });
});
