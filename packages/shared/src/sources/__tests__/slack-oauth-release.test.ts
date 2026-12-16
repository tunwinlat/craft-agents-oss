import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import { isOAuthRelayState } from '../../auth/oauth-relay.ts';
import {
  SLACK_SIGN_IN_UNAVAILABLE_MESSAGE,
  SlackSignInUnavailableError,
  exchangeSlackOAuth,
  isSlackOAuthConfigured,
  refreshSlackToken,
  slackLoopbackCallbackPort,
  slackRedirectUri,
  startSlackOAuth,
} from '../../auth/slack-oauth.ts';
import { SourceCredentialManager } from '../credential-manager.ts';
import type { FolderSourceConfig, LoadedSource } from '../types.ts';

// #70: release builds have no Slack app (no SLACK_OAUTH_CLIENT_ID/SECRET), and nothing goes
// through upstream's relay. The Slack module reads its env on each call, so each test sets it.
const ENV_KEYS = ['SLACK_OAUTH_CLIENT_ID', 'SLACK_OAUTH_CLIENT_SECRET', 'SLACK_OAUTH_RELAY_URL'] as const;
let savedEnv: Record<string, string | undefined> = {};
let fetchSpy: ReturnType<typeof spyOn<typeof globalThis, 'fetch'>>;

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async () =>
    new Response(JSON.stringify({ ok: true, access_token: 'xoxe-new', expires_in: 3600 }))) as unknown as typeof fetch);
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  fetchSpy.mockRestore();
});

function configureSlackApp(): void {
  process.env.SLACK_OAUTH_CLIENT_ID = 'slack-test-client';
  process.env.SLACK_OAUTH_CLIENT_SECRET = 'slack-test-secret';
}

function createSlackSource(): LoadedSource {
  return {
    config: {
      id: 'slack-id', slug: 'slack', name: 'Slack', type: 'api', provider: 'slack', enabled: true,
      api: { baseUrl: 'https://slack.com/api/', authType: 'oauth' },
    } as FolderSourceConfig,
    guide: null,
    folderPath: '/tmp/test/sources/slack',
    workspaceRootPath: '/tmp/test',
    workspaceId: 'test-workspace',
  };
}

const WEBUI_CALLBACK = 'https://hub.example.ts.net/api/oauth/callback';

describe('Slack without a Slack app (release builds)', () => {
  const credManager = new SourceCredentialManager();

  it('is reported as not configured', () => {
    expect(isSlackOAuthConfigured()).toBe(false);
    process.env.SLACK_OAUTH_CLIENT_ID = 'id-only';
    expect(isSlackOAuthConfigured()).toBe(false);
  });

  it('prepare refuses for desktop and web UI callbacks with the user-facing message', async () => {
    for (const options of [{ callbackUrl: 'http://localhost:6477/callback' }, { callbackPort: 6477 }, { callbackUrl: WEBUI_CALLBACK }]) {
      const attempt = credManager.prepareOAuth(createSlackSource(), options);
      await expect(attempt).rejects.toBeInstanceOf(SlackSignInUnavailableError);
      await expect(attempt).rejects.toThrow(SLACK_SIGN_IN_UNAVAILABLE_MESSAGE);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('never tells users to set the Slack env vars', () => {
    expect(SLACK_SIGN_IN_UNAVAILABLE_MESSAGE).not.toContain('SLACK_OAUTH');
    expect(SLACK_SIGN_IN_UNAVAILABLE_MESSAGE).toContain('token from your own Slack app');
  });

  it('refresh refuses without sending a request (no empty secret goes out)', async () => {
    await expect(refreshSlackToken('xoxe-refresh')).rejects.toBeInstanceOf(SlackSignInUnavailableError);
    await expect(refreshSlackToken('xoxe-refresh', 'some-client')).rejects.toBeInstanceOf(SlackSignInUnavailableError);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('code exchange refuses without sending a request', async () => {
    const result = await exchangeSlackOAuth({ code: 'c', codeVerifier: '', tokenEndpoint: '', clientId: '', redirectUri: WEBUI_CALLBACK } as never);
    expect(result).toEqual({ success: false, error: SLACK_SIGN_IN_UNAVAILABLE_MESSAGE });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('the in-process flow refuses before opening anything', async () => {
    expect(await startSlackOAuth({ service: 'full' })).toEqual({ success: false, error: SLACK_SIGN_IN_UNAVAILABLE_MESSAGE });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('Slack with a configured Slack app (dev builds, self-hosted servers)', () => {
  const credManager = new SourceCredentialManager();
  beforeEach(configureSlackApp);

  it('web UI: uses its own HTTPS callback as redirect_uri, with no relay envelope', async () => {
    const result = await credManager.prepareOAuth(createSlackSource(), { callbackUrl: WEBUI_CALLBACK });
    expect(result.provider).toBe('slack');
    expect(result.redirectUri).toBe(WEBUI_CALLBACK);
    const authUrl = new URL(result.authUrl);
    expect(authUrl.origin + authUrl.pathname).toBe('https://slack.com/oauth/v2/authorize');
    expect(authUrl.searchParams.get('redirect_uri')).toBe(WEBUI_CALLBACK);
    expect(authUrl.searchParams.get('client_id')).toBe('slack-test-client');
    expect(authUrl.searchParams.get('state')).toBe(result.state);
    expect(isOAuthRelayState(result.state)).toBe(false);
    expect(result.authUrl).not.toContain('thecraftagents.com');
  });

  it('desktop: refused without SLACK_OAUTH_RELAY_URL (Slack needs HTTPS; no default relay)', async () => {
    await expect(credManager.prepareOAuth(createSlackSource(), { callbackUrl: 'http://localhost:6477/callback' }))
      .rejects.toThrow('Slack requires an HTTPS redirect URI');
    await expect(credManager.prepareOAuth(createSlackSource(), { callbackPort: 6477 }))
      .rejects.toThrow('SLACK_OAUTH_RELAY_URL');
  });

  it('desktop: uses the configured HTTPS relay with the callback port', async () => {
    process.env.SLACK_OAUTH_RELAY_URL = 'https://relay.example.com/slack/callback';
    const result = await credManager.prepareOAuth(createSlackSource(), { callbackUrl: 'http://127.0.0.1:6480/callback' });
    expect(result.redirectUri).toBe('https://relay.example.com/slack/callback?port=6480');
    expect(new URL(result.authUrl).searchParams.get('redirect_uri')).toBe('https://relay.example.com/slack/callback?port=6480');
    expect(isOAuthRelayState(result.state)).toBe(false);
  });

  it('ignores a relay URL that is not HTTPS', () => {
    process.env.SLACK_OAUTH_RELAY_URL = 'http://relay.example.com/slack/callback';
    expect(() => slackRedirectUri({ callbackPort: 6477 })).toThrow('Slack requires an HTTPS redirect URI');
  });

  it('refresh uses the configured app and refuses a token from another app', async () => {
    await expect(refreshSlackToken('xoxe-refresh', 'other-client')).rejects.toThrow('different Slack app');
    expect(fetchSpy).not.toHaveBeenCalled();

    const result = await refreshSlackToken('xoxe-refresh', 'slack-test-client');
    expect(result.accessToken).toBe('xoxe-new');
    const init = fetchSpy.mock.calls[0]![1] as RequestInit;
    const auth = (init.headers as Record<string, string>).Authorization!;
    expect(Buffer.from(auth.replace('Basic ', ''), 'base64').toString()).toBe('slack-test-client:slack-test-secret');
  });
});

describe('slackLoopbackCallbackPort', () => {
  it('accepts desktop loopback callback targets only', () => {
    expect(slackLoopbackCallbackPort('http://localhost:6477/callback')).toBe(6477);
    expect(slackLoopbackCallbackPort('http://127.0.0.1:8914/callback')).toBe(8914);
    expect(slackLoopbackCallbackPort(WEBUI_CALLBACK)).toBeUndefined();
    expect(slackLoopbackCallbackPort('http://localhost:6477/oauth/callback')).toBeUndefined();
    expect(slackLoopbackCallbackPort('http://localhost/callback')).toBeUndefined();
    expect(slackLoopbackCallbackPort('http://localhost:80/callback')).toBeUndefined();
    expect(slackLoopbackCallbackPort('https://localhost:6477/callback')).toBeUndefined();
    expect(slackLoopbackCallbackPort('not a url')).toBeUndefined();
    expect(slackLoopbackCallbackPort(undefined)).toBeUndefined();
  });
});
