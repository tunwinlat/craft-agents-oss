/**
 * The Pi subprocess never inherits another connection's credentials from process.env: the Pi
 * SDK would authenticate with them, and its agent runs shell commands with that environment.
 */
import { afterEach, describe, expect, it } from 'bun:test'
import { FORBIDDEN_BUILD_ENV } from '@craft-agent/session-tools-core/secret-env'
import { buildPiSubprocessEnv } from '../pi-agent.ts'

/** OAuth client credentials and every release build secret (issue #72), as concrete names. */
const INHERITED_SECRETS = [
  'GOOGLE_OAUTH_CLIENT_ID',
  'GOOGLE_OAUTH_CLIENT_SECRET',
  'SLACK_OAUTH_CLIENT_ID',
  'SLACK_OAUTH_CLIENT_SECRET',
  'MICROSOFT_OAUTH_CLIENT_ID',
  'MICROSOFT_OAUTH_CLIENT_SECRET',
  'CODEX_HOME',
  ...FORBIDDEN_BUILD_ENV.filter((r) => r.secret && !r.userCredential).map((r) => r.name.replace(/^\*/, 'ACME').replace(/\*$/, 'ACME')),
]

const KEYS = [
  'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'AWS_ACCESS_KEY_ID', 'OPENAI_API_KEY',
  'CRAFT_SERVER_TOKEN', 'CRAFT_WEBUI_PASSWORD', 'CRAFT_WEBUI_SESSION_SECRET', 'ANTHROPIC_OAUTH_TOKEN',
  ...INHERITED_SECRETS,
]
// What the app started with (the test runner's environment, read when the modules loaded).
const startup = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]))

afterEach(() => {
  for (const [key, value] of Object.entries(startup)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

describe('buildPiSubprocessEnv', () => {
  it("leaves out connection credentials something put into process.env after startup", () => {
    process.env.ANTHROPIC_API_KEY = 'sk-claude-connection'
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'claude-account-token'
    process.env.ANTHROPIC_BASE_URL = 'https://gateway.example.com'

    const env = buildPiSubprocessEnv({ awsEnv: {} })

    expect(env.ANTHROPIC_API_KEY).toBe(startup.ANTHROPIC_API_KEY)
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe(startup.CLAUDE_CODE_OAUTH_TOKEN)
    expect(env.ANTHROPIC_BASE_URL).toBe(startup.ANTHROPIC_BASE_URL)
  })

  it("keeps the user's own environment and adds the session's own values", () => {
    process.env.OPENAI_API_KEY = 'sk-users-own-shell-key'

    const env = buildPiSubprocessEnv({
      envOverrides: { CRAFT_WORKSPACE_PATH: '/ws' },
      awsEnv: { AWS_ACCESS_KEY_ID: 'AKIA_BEDROCK_CONNECTION' },
      sessionDir: '/ws/sessions/s1',
    })

    expect(env.OPENAI_API_KEY).toBe('sk-users-own-shell-key')
    expect(env.PATH).toBe(process.env.PATH)
    expect(env.CRAFT_WORKSPACE_PATH).toBe('/ws')
    // A Bedrock connection's own IAM keys go in after the reset.
    expect(env.AWS_ACCESS_KEY_ID).toBe('AKIA_BEDROCK_CONNECTION')
    expect(env.CRAFT_SESSION_DIR).toBe('/ws/sessions/s1')
  })

  it('never passes on Craft server secrets', () => {
    process.env.CRAFT_SERVER_TOKEN = 'server-token'
    process.env.CRAFT_WEBUI_PASSWORD = 'webui-password'
    process.env.CRAFT_WEBUI_SESSION_SECRET = 'session-secret'

    const env = buildPiSubprocessEnv({
      envOverrides: { CRAFT_SERVER_TOKEN: 'override-token', CRAFT_WORKSPACE_PATH: '/ws' },
      awsEnv: {},
    })

    expect(env.CRAFT_SERVER_TOKEN).toBeUndefined()
    expect(env.CRAFT_WEBUI_PASSWORD).toBeUndefined()
    expect(env.CRAFT_WEBUI_SESSION_SECRET).toBeUndefined()
    expect(env.CRAFT_WORKSPACE_PATH).toBe('/ws')
  })

  it('strips MUSKEG_-named server secrets too (should one ever reach the env) and keeps MUSKEG_WORKSPACE_PATH', () => {
    process.env.MUSKEG_SERVER_TOKEN = 'server-token'
    process.env.MUSKEG_WEBUI_PASSWORD = 'webui-password'

    const env = buildPiSubprocessEnv({
      envOverrides: { MUSKEG_SERVER_TOKEN: 'override-token', MUSKEG_WEBUI_SESSION_SECRET: 's', MUSKEG_WORKSPACE_PATH: '/ws' },
      awsEnv: {},
    })

    expect(env.MUSKEG_SERVER_TOKEN).toBeUndefined()
    expect(env.MUSKEG_WEBUI_PASSWORD).toBeUndefined()
    expect(env.MUSKEG_WEBUI_SESSION_SECRET).toBeUndefined()
    expect(env.MUSKEG_WORKSPACE_PATH).toBe('/ws')
    delete process.env.MUSKEG_SERVER_TOKEN
    delete process.env.MUSKEG_WEBUI_PASSWORD
  })

  it('never passes on OAuth client credentials or release build secrets; keeps the Pi SDK token', () => {
    for (const key of INHERITED_SECRETS) process.env[key] = `value-of-${key}`
    process.env.ANTHROPIC_OAUTH_TOKEN = 'users-own-pi-token'

    const env = buildPiSubprocessEnv({ envOverrides: { SLACK_OAUTH_CLIENT_SECRET: 'from-an-override' }, awsEnv: {} })

    for (const key of INHERITED_SECRETS) expect(env[key]).toBeUndefined()
    expect(env.ANTHROPIC_OAUTH_TOKEN).toBe('users-own-pi-token')
    expect(env.PATH).toBe(process.env.PATH)
    expect(env.HOME).toBe(process.env.HOME)
  })
})
