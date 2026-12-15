/**
 * Slack OAuth flow using Slack's OAuth 2.0 v2
 *
 * This module handles the complete Slack OAuth flow for USER authentication:
 * 1. Opens browser for Slack consent screen
 * 2. Receives authorization code via local callback server
 * 3. Exchanges code for user access token
 * 4. Returns tokens and workspace info
 *
 * Uses user_scope (not scope) to authenticate as the user, not as a bot.
 * This allows posting messages as the authenticated user.
 */

import { URL } from 'url';
import { randomBytes } from 'crypto';
import { openUrl } from '../utils/open-url.ts';
import { createCallbackServer, type AppType } from './callback-server.ts';
import type { SlackService } from '../sources/types.ts';
import { type OAuthSessionContext, buildOAuthDeeplinkUrl } from './types.ts';
import type { PreparedOAuthFlow, OAuthExchangeParams, OAuthExchangeResult } from './oauth-flow-types.ts';

// Re-export for convenience
export type { SlackService } from '../sources/types.ts';

// Slack OAuth endpoints
const SLACK_AUTH_URL = 'https://slack.com/oauth/v2/authorize';

/**
 * Shown wherever Slack sign-in is asked for in a build without a Slack app
 * (release builds ship no Slack client: a desktop app can't keep its secret).
 * Stable text: clients may compare against it.
 */
export const SLACK_SIGN_IN_UNAVAILABLE_MESSAGE =
  "Slack sign-in isn't available in this build because it has no built-in Slack app. " +
  'Connect Slack with a token from your own Slack app instead. Ask the agent to set it up.';

/** Thrown when Slack sign-in, token exchange or refresh is asked for without a Slack app. */
export class SlackSignInUnavailableError extends Error {
  readonly code = 'SLACK_SIGN_IN_UNAVAILABLE';
  constructor() {
    super(SLACK_SIGN_IN_UNAVAILABLE_MESSAGE);
    this.name = 'SlackSignInUnavailableError';
  }
}

/**
 * The Slack app this build or server uses: `SLACK_OAUTH_CLIENT_ID` and
 * `SLACK_OAUTH_CLIENT_SECRET` (inlined into dev builds, or set in a server's
 * environment). Null when either is missing. Read on every call so a server's
 * environment and tests both apply.
 */
function getSlackClient(): { clientId: string; clientSecret: string } | null {
  const clientId = process.env.SLACK_OAUTH_CLIENT_ID || '';
  const clientSecret = process.env.SLACK_OAUTH_CLIENT_SECRET || '';
  return clientId && clientSecret ? { clientId, clientSecret } : null;
}

function requireSlackClient(): { clientId: string; clientSecret: string } {
  const client = getSlackClient();
  if (!client) throw new SlackSignInUnavailableError();
  return client;
}

/**
 * Port of a desktop loopback callback target (`http://localhost:<port>/callback`
 * or 127.0.0.1 / [::1]), or undefined for anything else.
 */
export function slackLoopbackCallbackPort(callbackUrl: string | undefined): number | undefined {
  if (!callbackUrl) return undefined;
  let url: URL;
  try {
    url = new URL(callbackUrl);
  } catch {
    return undefined;
  }
  const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  if (url.protocol !== 'http:' || !loopback || url.pathname !== '/callback' || !url.port) return undefined;
  const port = Number(url.port);
  return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : undefined;
}

/**
 * Optional `SLACK_OAUTH_RELAY_URL`: an HTTPS redirect URI registered in your own
 * Slack app that forwards `code` and `state` to `http://localhost:<port>/callback`,
 * taking the port from its `?port=` query. Only needed for desktop sign-in with
 * your own Slack app, because Slack requires HTTPS redirect URIs. Nothing is
 * relayed unless it is set.
 */
function getSlackRelayUrl(): string | undefined {
  const value = process.env.SLACK_OAUTH_RELAY_URL?.trim();
  if (!value) return undefined;
  try {
    return new URL(value).protocol === 'https:' ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The redirect_uri for a Slack sign-in. An HTTPS callback (the web UI's own
 * `/api/oauth/callback`) is used directly; register it in the Slack app. A desktop
 * loopback callback needs `SLACK_OAUTH_RELAY_URL`, otherwise it is refused.
 */
export function slackRedirectUri(options: { callbackPort?: number; callbackUrl?: string }): string {
  if (options.callbackUrl) {
    try {
      if (new URL(options.callbackUrl).protocol === 'https:') return options.callbackUrl;
    } catch {
      // fall through to the loopback checks
    }
  }
  const port = options.callbackUrl ? slackLoopbackCallbackPort(options.callbackUrl) : options.callbackPort;
  const relay = getSlackRelayUrl();
  if (port !== undefined && relay) {
    const url = new URL(relay);
    url.searchParams.set('port', String(port));
    return url.toString();
  }
  throw new Error(
    'Slack requires an HTTPS redirect URI. To sign in from the desktop app with your own Slack app, ' +
    'set SLACK_OAUTH_RELAY_URL to an HTTPS redirect registered in that app that forwards to ' +
    'http://localhost:<port>/callback (port from its ?port= query), or sign in from the web UI.'
  );
}
const SLACK_TOKEN_URL = 'https://slack.com/api/oauth.v2.access';

/**
 * Predefined USER scope sets for common Slack services
 * These are user scopes (user_scope), not bot scopes (scope)
 * User scopes allow acting as the authenticated user
 */
export const SLACK_SERVICE_SCOPES: Record<SlackService, string[]> = {
  messaging: ['chat:write'],
  channels: ['channels:read', 'channels:history', 'groups:read', 'groups:history'],
  users: ['users:read', 'users:read.email'],
  files: ['files:read', 'files:write'],
  full: [
    'chat:write',
    'channels:read',
    'channels:history',
    'groups:read',
    'groups:history',
    'users:read',
    'users:read.email',
    'files:read',
    'files:write',
    'reactions:read',
    'reactions:write',
    'im:read',
    'im:history',
    'im:write',
    'mpim:read',
    'mpim:history',
    'search:read',
  ],
};

/**
 * Options for starting Slack OAuth flow
 */
export interface SlackOAuthOptions {
  /** Slack service to authenticate (uses predefined scopes) */
  service?: SlackService;
  /** Custom user scopes (overrides service scopes if provided) */
  userScopes?: string[];
  /** App type for callback server styling */
  appType?: AppType;
  /** Session context for building deeplink back to chat after OAuth */
  sessionContext?: OAuthSessionContext;
}

/**
 * Result of Slack OAuth flow
 */
export interface SlackOAuthResult {
  success: boolean;
  /** User access token (xoxp-...) for acting as the user */
  accessToken?: string;
  /** Refresh token for token rotation (if enabled in Slack app settings) */
  refreshToken?: string;
  /** Token expiration timestamp (ms) - only if token rotation is enabled */
  expiresAt?: number;
  /** Slack workspace ID */
  teamId?: string;
  /** Slack workspace name */
  teamName?: string;
  /** Authenticated user ID */
  userId?: string;
  /** Error message if failed */
  error?: string;
}

/**
 * Generate random state for CSRF protection
 */
function generateState(): string {
  return randomBytes(16).toString('hex');
}

/**
 * Exchange authorization code for tokens
 * Slack uses HTTP Basic auth for token exchange
 */
async function exchangeCodeForTokens(
  code: string,
  redirectUri: string
): Promise<{
  accessToken: string;
  refreshToken?: string;
  expiresIn?: number;
  teamId: string;
  teamName: string;
  userId: string;
}> {
  // Use HTTP Basic auth as recommended by Slack
  const { clientId, clientSecret } = requireSlackClient();
  const authHeader = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');

  const params = new URLSearchParams({
    code,
    redirect_uri: redirectUri,
  });

  const response = await fetch(SLACK_TOKEN_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: `Basic ${authHeader}`,
    },
    body: params.toString(),
  });

  const data = (await response.json()) as {
    ok: boolean;
    error?: string;
    // For user tokens, these come from authed_user
    authed_user?: {
      id: string;
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
    };
    team?: { id: string; name: string };
  };

  if (!data.ok) {
    throw new Error(`Slack token exchange failed: ${data.error || 'Unknown error'}`);
  }

  // User token is in authed_user.access_token
  if (!data.authed_user?.access_token) {
    throw new Error('No user access token received. Make sure user_scope is set in the OAuth request.');
  }

  return {
    accessToken: data.authed_user.access_token,
    refreshToken: data.authed_user.refresh_token,
    expiresIn: data.authed_user.expires_in,
    teamId: data.team?.id || '',
    teamName: data.team?.name || '',
    userId: data.authed_user.id,
  };
}

/**
 * Refresh Slack access token using refresh token
 * Note: Token rotation must be enabled in Slack app settings for refresh tokens
 */
export async function refreshSlackToken(
  refreshToken: string,
  clientId?: string
): Promise<{ accessToken: string; expiresAt?: number }> {
  // No Slack app: nothing to refresh with (never send an empty secret)
  const client = requireSlackClient();
  // The secret only belongs with its own client ID; a token from another Slack app needs a new sign-in
  if (clientId && clientId !== client.clientId) {
    throw new Error('This Slack token was issued to a different Slack app. Sign in again or use a token.');
  }
  const authHeader = Buffer.from(`${client.clientId}:${client.clientSecret}`).toString('base64');

  const params = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
  });

  const response = await fetch(SLACK_TOKEN_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: `Basic ${authHeader}`,
    },
    body: params.toString(),
  });

  const data = (await response.json()) as {
    ok: boolean;
    error?: string;
    access_token?: string;
    expires_in?: number;
  };

  if (!data.ok) {
    throw new Error(`Failed to refresh Slack token: ${data.error}`);
  }

  return {
    accessToken: data.access_token!,
    expiresAt: data.expires_in ? Date.now() + data.expires_in * 1000 : undefined,
  };
}

/**
 * Check if Slack OAuth is configured (client ID and secret are set)
 */
export function isSlackOAuthConfigured(): boolean {
  return getSlackClient() !== null;
}

/**
 * Get user scopes for a Slack service or use custom scopes
 */
export function getSlackScopes(options: SlackOAuthOptions): string[] {
  // Custom scopes take precedence
  if (options.userScopes && options.userScopes.length > 0) {
    return options.userScopes;
  }

  // Use predefined service scopes
  if (options.service && options.service in SLACK_SERVICE_SCOPES) {
    return SLACK_SERVICE_SCOPES[options.service];
  }

  // Default to full workspace scopes
  return SLACK_SERVICE_SCOPES.full;
}

/**
 * Options for preparing a Slack OAuth flow (server-side, no browser interaction)
 */
export interface PrepareSlackOAuthOptions {
  service?: SlackService;
  userScopes?: string[];
  /** Port for the local callback server (Electron). One of callbackPort or callbackUrl required. */
  callbackPort?: number;
  /** Full callback URL (WebUI). Takes precedence over callbackPort. */
  callbackUrl?: string;
}

/**
 * Prepare a Slack OAuth flow without starting a callback server or opening a browser.
 * Returns everything needed to construct the auth URL and later exchange the code.
 *
 * Throws SlackSignInUnavailableError without a Slack app, and refuses a desktop
 * callback unless SLACK_OAUTH_RELAY_URL is set (see slackRedirectUri).
 */
export function prepareSlackOAuth(options: PrepareSlackOAuthOptions): PreparedOAuthFlow {
  const { clientId, clientSecret } = requireSlackClient();

  const userScopes = getSlackScopes(options);
  const state = generateState();
  const redirectUri = slackRedirectUri(options);

  const authUrl = new URL(SLACK_AUTH_URL);
  authUrl.searchParams.set('client_id', clientId);
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('state', state);
  authUrl.searchParams.set('user_scope', userScopes.join(','));

  return {
    authUrl: authUrl.toString(),
    state,
    codeVerifier: '',  // Slack doesn't use PKCE
    tokenEndpoint: SLACK_TOKEN_URL,
    clientId,
    clientSecret,
    redirectUri,
    provider: 'slack',
  };
}

/**
 * Exchange a Slack authorization code for tokens (server-side).
 * Slack uses HTTP Basic auth (client_id:client_secret) for token exchange.
 */
export async function exchangeSlackOAuth(params: OAuthExchangeParams): Promise<OAuthExchangeResult> {
  try {
    const tokens = await exchangeCodeForTokens(params.code, params.redirectUri);

    return {
      success: true,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: tokens.expiresIn ? Date.now() + tokens.expiresIn * 1000 : undefined,
      email: tokens.teamName,  // Use teamName as the identifier
    };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Slack OAuth exchange failed',
    };
  }
}

/**
 * Start Slack OAuth flow for USER authentication
 *
 * Opens browser for Slack consent, handles callback, and returns user token + workspace info.
 * Uses user_scope to authenticate as the user (not a bot), allowing you to post as yourself.
 *
 * @example
 * // Authenticate with full workspace access
 * const result = await startSlackOAuth({ service: 'full' });
 *
 * @example
 * // Authenticate for messaging only
 * const result = await startSlackOAuth({ service: 'messaging' });
 *
 * @example
 * // Authenticate with custom scopes
 * const result = await startSlackOAuth({
 *   userScopes: ['chat:write', 'users:read']
 * });
 */
export async function startSlackOAuth(options: SlackOAuthOptions = {}): Promise<SlackOAuthResult> {
  try {
    // Without a Slack app there is nothing to sign in with
    const client = getSlackClient();
    if (!client) {
      return { success: false, error: SLACK_SIGN_IN_UNAVAILABLE_MESSAGE };
    }

    // Get user scopes for this request
    const userScopes = getSlackScopes(options);

    // Generate state for CSRF protection
    const state = generateState();

    // Start local HTTP callback server with deeplink for returning to chat session
    const appType = options.appType || 'electron';
    const deeplinkUrl = buildOAuthDeeplinkUrl(options.sessionContext);
    const callbackServer = await createCallbackServer({ appType, deeplinkUrl });
    // Only the callback carrying this state is accepted (forged ones don't end the wait)
    callbackServer.expectState(state);

    // Slack requires HTTPS: a desktop callback goes through SLACK_OAUTH_RELAY_URL or is refused
    let redirectUri: string;
    try {
      redirectUri = slackRedirectUri({ callbackPort: Number(new URL(callbackServer.url).port) });
    } catch (error) {
      callbackServer.close();
      throw error;
    }

    // Build authorization URL
    // Use user_scope (not scope) to get a user token instead of bot token
    const authUrl = new URL(SLACK_AUTH_URL);
    authUrl.searchParams.set('client_id', client.clientId);
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('state', state);
    // user_scope = authenticate as user, scope = install bot
    authUrl.searchParams.set('user_scope', userScopes.join(','));

    // Open browser for authorization
    await openUrl(authUrl.toString());

    // Wait for callback
    const callback = await callbackServer.promise;

    // Verify state
    if (callback.query.state !== state) {
      return {
        success: false,
        error: 'OAuth state mismatch - possible CSRF attack',
      };
    }

    // Check for error
    if (callback.query.error) {
      return {
        success: false,
        error: callback.query.error_description || callback.query.error,
      };
    }

    // Get authorization code
    const code = callback.query.code;
    if (!code) {
      return {
        success: false,
        error: 'No authorization code received',
      };
    }

    // Exchange code for tokens
    const tokens = await exchangeCodeForTokens(code, redirectUri);

    return {
      success: true,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: tokens.expiresIn ? Date.now() + tokens.expiresIn * 1000 : undefined,
      teamId: tokens.teamId,
      teamName: tokens.teamName,
      userId: tokens.userId,
    };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error during Slack OAuth',
    };
  }
}
