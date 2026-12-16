/**
 * Child processes never inherit OAuth client IDs/secrets (`*_OAUTH_*`) or the release build
 * secrets from the app's environment (issue #72). Tool processes get no inherited credentials at all.
 */
import { describe, expect, it } from 'bun:test'
import { FORBIDDEN_BUILD_ENV, SERVER_SECRET_ENV_NAMES } from '@craft-agent/session-tools-core/secret-env'
import { agentSubprocessEnv, toolSubprocessEnv } from '../child-env.ts'
import { SERVER_SECRET_ENV_KEYS_ALL_FORMS } from '../server-secrets.ts'

const SECRETS = [
  'GOOGLE_OAUTH_CLIENT_ID',
  'GOOGLE_OAUTH_CLIENT_SECRET',
  'SLACK_OAUTH_CLIENT_ID',
  'SLACK_OAUTH_CLIENT_SECRET',
  'MICROSOFT_OAUTH_CLIENT_ID',
  'MICROSOFT_OAUTH_CLIENT_SECRET',
  ...FORBIDDEN_BUILD_ENV.filter((r) => r.secret && !r.userCredential).map((r) => r.name.replace(/^\*/, 'ACME').replace(/\*$/, 'ACME')),
  'CODEX_HOME',
  'CRAFT_MCP_SECRET',
  'MUSKEG_MCP_SECRET',
  'CRAFT_SERVER_TOKEN',
  'MUSKEG_SERVER_TOKEN_FILE',
]

/** Standard user credentials (az, Terraform, Apple tooling): stripped from tools, kept for agent shells. */
const USER_CREDENTIALS = [
  'AZURE_TENANT_ID', 'AZURE_CLIENT_ID', 'AZURE_CLIENT_SECRET', 'AZURE_CLIENT_CERTIFICATE_PATH',
  'AZURE_CLIENT_CERTIFICATE_PASSWORD', 'AZURE_USERNAME', 'AZURE_PASSWORD', 'APPLE_ID', 'APPLE_TEAM_ID',
]

const BASE = { PATH: '/usr/bin:/bin', HOME: '/home/user', SHELL: '/bin/bash' }

function envWith(names: string[]): NodeJS.ProcessEnv {
  return { ...BASE, ...Object.fromEntries(names.map((n) => [n, `value-of-${n}`])) }
}

describe('toolSubprocessEnv', () => {
  it('strips every secret; PATH, HOME and SHELL pass', () => {
    expect(toolSubprocessEnv(envWith([...SECRETS, ...USER_CREDENTIALS, 'ANTHROPIC_API_KEY', 'GH_TOKEN', 'GITLAB_TOKEN', 'DB_PASSWORD']))).toEqual(BASE)
  })
})

describe('agentSubprocessEnv', () => {
  it('strips OAuth client credentials, release secrets and server secrets', () => {
    expect(agentSubprocessEnv(envWith(SECRETS))).toEqual(BASE)
  })

  it("keeps the agent's own auth keys and the user's other variables", () => {
    const env = agentSubprocessEnv(
      envWith(['CLAUDE_CODE_OAUTH_TOKEN', 'GOOGLE_OAUTH_CLIENT_SECRET', 'GH_TOKEN', 'GITLAB_TOKEN', 'AWS_ACCESS_KEY_ID']),
      ['CLAUDE_CODE_OAUTH_TOKEN'],
    )
    expect(env).toEqual({
      ...BASE,
      CLAUDE_CODE_OAUTH_TOKEN: 'value-of-CLAUDE_CODE_OAUTH_TOKEN',
      GH_TOKEN: 'value-of-GH_TOKEN',
      GITLAB_TOKEN: 'value-of-GITLAB_TOKEN',
      AWS_ACCESS_KEY_ID: 'value-of-AWS_ACCESS_KEY_ID',
    })
  })

  it('keeps standard user credentials (Azure identity, Apple ID) for the agent shell', () => {
    expect(agentSubprocessEnv(envWith([...SECRETS, ...USER_CREDENTIALS]))).toEqual(envWith(USER_CREDENTIALS))
  })

  it('never lets an allow-list name re-admit a server secret', () => {
    expect(agentSubprocessEnv(envWith(['CRAFT_SERVER_TOKEN']), ['CRAFT_SERVER_TOKEN'])).toEqual(BASE)
  })
})

describe('server secret names', () => {
  it('session-tools-core mirrors SERVER_SECRET_ENV_KEYS_ALL_FORMS', () => {
    expect([...SERVER_SECRET_ENV_NAMES].sort()).toEqual([...SERVER_SECRET_ENV_KEYS_ALL_FORMS].sort())
  })
})
