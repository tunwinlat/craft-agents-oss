import { describe, expect, it } from 'bun:test';
import {
  CHILD_ENV_DENY_RULES,
  FORBIDDEN_BUILD_ENV,
  GITHUB_TOKEN_VARS,
  TOOL_ENV_DENY_RULES,
  isDeniedEnvName,
  matchesEnvName,
  withoutDeniedEnv,
  withoutToolSecrets,
} from './secret-env.ts';

/** A concrete variable name for a rule: `*_X` → `ACME_X`, `X_*` → `X_ACME`. */
function concrete(rule: string): string {
  return rule.replace(/^\*/, 'ACME').replace(/\*$/, 'ACME');
}

const OAUTH_NAMES = [
  'GOOGLE_OAUTH_CLIENT_ID',
  'GOOGLE_OAUTH_CLIENT_SECRET',
  'SLACK_OAUTH_CLIENT_ID',
  'SLACK_OAUTH_CLIENT_SECRET',
  'MICROSOFT_OAUTH_CLIENT_ID',
  'MICROSOFT_OAUTH_CLIENT_SECRET',
  'MICROSOFT_OAUTH_TENANT',
  'ACME_OAUTH_REFRESH_TOKEN',
];

const SECRET_BUILD_NAMES = FORBIDDEN_BUILD_ENV.filter((r) => r.secret && !r.userCredential).map((r) => concrete(r.name));

/** Standard user credentials: forbidden in release builds, stripped from tools, kept for agent shells. */
const USER_CREDENTIAL_NAMES = [
  'AZURE_TENANT_ID', 'AZURE_CLIENT_ID', 'AZURE_CLIENT_SECRET', 'AZURE_CLIENT_CERTIFICATE_PATH',
  'AZURE_CLIENT_CERTIFICATE_PASSWORD', 'AZURE_USERNAME', 'AZURE_PASSWORD', 'APPLE_ID', 'APPLE_APP_SPECIFIC_PASSWORD',
];

/** Stripped from every child: Codex profile location and the Codex bridge secret. */
const OTHER_CHILD_SECRETS = ['CODEX_HOME', 'CRAFT_MCP_SECRET', 'MUSKEG_MCP_SECRET'];

/** Generic secret suffixes: stripped from tools, kept for agents. */
const GENERIC_NAMES = ['GITLAB_TOKEN', 'DB_PASSWORD', 'WEBHOOK_SECRET', 'ACME_API_KEY', 'DEPLOY_PRIVATE_KEY'];

const UNRELATED = { PATH: '/usr/bin:/bin', HOME: '/home/user', LANG: 'en_US.UTF-8', OAUTHLIB_DEBUG: '1' };

function envWith(names: string[]): Record<string, string> {
  return { ...UNRELATED, ...Object.fromEntries(names.map((n) => [n, `value-of-${n}`])) };
}

describe('matchesEnvName', () => {
  it('matches *INFIX* rules anywhere in the name, case-insensitively', () => {
    expect(matchesEnvName('*_OAUTH_*', 'GOOGLE_OAUTH_CLIENT_SECRET')).toBe(true);
    expect(matchesEnvName('*_OAUTH_*', 'google_oauth_client_secret')).toBe(true);
    expect(matchesEnvName('*_OAUTH_*', 'OAUTHLIB_DEBUG')).toBe(false);
    expect(matchesEnvName('*_OAUTH_*', 'GOOGLE_OAUTH')).toBe(false);
  });

  it('keeps the prefix, suffix and exact forms the release guard relies on', () => {
    expect(matchesEnvName('*_OAUTH_CLIENT_SECRET', 'X_OAUTH_CLIENT_SECRET')).toBe(true);
    expect(matchesEnvName('*_OAUTH_CLIENT_SECRET', 'X_OAUTH_CLIENT_SECRETS')).toBe(false);
    expect(matchesEnvName('APPLE_*', 'APPLE_ID')).toBe(true);
    expect(matchesEnvName('APPLE_*', 'PINEAPPLE_ID')).toBe(false);
    expect(matchesEnvName('CSC_LINK', 'WIN_CSC_LINK')).toBe(false);
  });
});

describe('CHILD_ENV_DENY_RULES', () => {
  it('covers *_OAUTH_* and every build/signing secret the release guard checks, except user credentials', () => {
    expect(CHILD_ENV_DENY_RULES).toContain('*_OAUTH_*');
    for (const rule of FORBIDDEN_BUILD_ENV.filter((r) => r.secret)) {
      expect(CHILD_ENV_DENY_RULES.includes(rule.name)).toBe(!rule.userCredential);
      expect(TOOL_ENV_DENY_RULES).toContain(rule.name);
    }
  });

  it('keeps standard user credentials (Azure identity, Apple ID) for agent shells; tools never get them', () => {
    expect(withoutDeniedEnv(envWith(USER_CREDENTIAL_NAMES), CHILD_ENV_DENY_RULES)).toEqual(envWith(USER_CREDENTIAL_NAMES));
    expect(withoutToolSecrets(envWith(USER_CREDENTIAL_NAMES))).toEqual(UNRELATED);
  });

  it('the release guard still forbids the user credentials (the two lists stay separate)', () => {
    const forbidden = (name: string) => FORBIDDEN_BUILD_ENV.some((r) => matchesEnvName(r.name, name));
    for (const name of USER_CREDENTIAL_NAMES) expect(forbidden(name)).toBe(true);
    expect(FORBIDDEN_BUILD_ENV.some((r) => r.name === '*_OAUTH_*')).toBe(false);
  });

  it('leaves build switches that hold no secret alone', () => {
    for (const rule of FORBIDDEN_BUILD_ENV.filter((r) => !r.secret)) {
      expect(isDeniedEnvName(rule.name, CHILD_ENV_DENY_RULES)).toBe(false);
    }
  });

  it('strips OAuth client IDs/secrets, release build secrets and CODEX_HOME; PATH and HOME pass', () => {
    const env = withoutDeniedEnv(envWith([...OAUTH_NAMES, ...SECRET_BUILD_NAMES, ...OTHER_CHILD_SECRETS]), CHILD_ENV_DENY_RULES);
    expect(env).toEqual(UNRELATED);
  });

  it('keeps generic *_TOKEN/*_SECRET names and GitHub tokens for agent shells (gh and similar CLIs)', () => {
    const kept = [...GENERIC_NAMES, ...GITHUB_TOKEN_VARS.map((r) => r.name)];
    expect(withoutDeniedEnv(envWith(kept), CHILD_ENV_DENY_RULES)).toEqual(envWith(kept));
  });

  it('strips lower- and mixed-case spellings (Windows env names are case-insensitive)', () => {
    const env = withoutDeniedEnv(envWith(['google_oauth_client_secret', 'Slack_OAuth_Client_Id', 'csc_key_password']), CHILD_ENV_DENY_RULES);
    expect(env).toEqual(UNRELATED);
  });

  it("keeps the names a caller allows (an agent's own credential), nothing else", () => {
    const env = withoutDeniedEnv(envWith(['CLAUDE_CODE_OAUTH_TOKEN', 'GOOGLE_OAUTH_CLIENT_SECRET']), CHILD_ENV_DENY_RULES, {
      allow: ['CLAUDE_CODE_OAUTH_TOKEN'],
    });
    expect(env).toEqual({ ...UNRELATED, CLAUDE_CODE_OAUTH_TOKEN: 'value-of-CLAUDE_CODE_OAUTH_TOKEN' });
  });
});

describe('withoutToolSecrets', () => {
  it('strips OAuth, release secrets, CODEX_HOME, generic *_TOKEN etc., LLM credentials and server secrets', () => {
    const names = [
      ...OAUTH_NAMES,
      ...SECRET_BUILD_NAMES,
      ...OTHER_CHILD_SECRETS,
      ...USER_CREDENTIAL_NAMES,
      ...GENERIC_NAMES,
      'Github_Token',
      ...GITHUB_TOKEN_VARS.map((r) => r.name),
      'ANTHROPIC_API_KEY',
      'CLAUDE_CODE_OAUTH_TOKEN',
      'ANTHROPIC_OAUTH_TOKEN',
      'AWS_SECRET_ACCESS_KEY',
      'CRAFT_SERVER_TOKEN',
      'MUSKEG_WEBUI_PASSWORD_FILE',
    ];
    expect(withoutToolSecrets(envWith(names))).toEqual(UNRELATED);
  });

  it('drops undefined values and returns a copy', () => {
    const source: Record<string, string | undefined> = { PATH: '/bin', EMPTY: undefined };
    const env = withoutToolSecrets(source);
    expect(env).toEqual({ PATH: '/bin' });
    expect(env).not.toBe(source);
  });

  it('is a superset of the agent rules', () => {
    for (const rule of CHILD_ENV_DENY_RULES) expect(TOOL_ENV_DENY_RULES).toContain(rule);
  });
});
