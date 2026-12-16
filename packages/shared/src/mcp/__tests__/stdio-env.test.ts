/**
 * A local (stdio) MCP server never inherits the app's OAuth client credentials, release build
 * secrets or LLM/server credentials (issue #72). Spawns a real fixture server that reports the
 * names of its environment variables, through both spawn paths: the source client and the
 * connection test.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { FORBIDDEN_BUILD_ENV } from '@craft-agent/session-tools-core/secret-env'
import { CraftMcpClient } from '../client.ts'
import { validateStdioMcpConnection } from '../validation.ts'

const HERE = dirname(fileURLToPath(import.meta.url))
const FIXTURE = join(HERE, 'fixtures', 'mcp-server-env.mjs')

const SECRET_NAMES = [
  'GOOGLE_OAUTH_CLIENT_ID',
  'GOOGLE_OAUTH_CLIENT_SECRET',
  'SLACK_OAUTH_CLIENT_ID',
  'SLACK_OAUTH_CLIENT_SECRET',
  'MICROSOFT_OAUTH_CLIENT_ID',
  'MICROSOFT_OAUTH_CLIENT_SECRET',
  ...FORBIDDEN_BUILD_ENV.filter((r) => r.secret).map((r) => r.name.replace(/^\*/, 'ACME').replace(/\*$/, 'ACME')),
  'APPLE_ID',
  'CODEX_HOME',
  'ANTHROPIC_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CRAFT_SERVER_TOKEN',
  'GITLAB_TOKEN',
]

const saved = new Map<string, string | undefined>()

beforeEach(() => {
  for (const name of [...SECRET_NAMES, 'MCP_ENV_TEST_MARKER']) saved.set(name, process.env[name])
  for (const name of SECRET_NAMES) process.env[name] = `test-value-${name.toLowerCase()}`
  process.env.MCP_ENV_TEST_MARKER = '1'
})

afterEach(() => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  saved.clear()
})

async function childEnvNames(config: { env?: Record<string, string> } = {}): Promise<string[]> {
  const client = new CraftMcpClient({ transport: 'stdio', command: process.execPath, args: [FIXTURE], env: config.env })
  try {
    const result = (await client.callTool('env', {})) as { content: { text: string }[] }
    return JSON.parse(result.content[0]!.text) as string[]
  } finally {
    await client.close()
  }
}

describe('stdio MCP server environment', () => {
  it('has none of the secrets; PATH, HOME and other variables pass', async () => {
    const names = await childEnvNames()
    for (const name of SECRET_NAMES) expect(names).not.toContain(name)
    expect(names).toContain('PATH')
    if (process.env.HOME) expect(names).toContain('HOME')
    expect(names).toContain('MCP_ENV_TEST_MARKER')
  }, 15000)

  it("still passes a variable the source's own config sets", async () => {
    const names = await childEnvNames({ env: { GOOGLE_OAUTH_CLIENT_ID: 'configured-for-this-server', GITLAB_TOKEN: 'configured' } })
    expect(names).toContain('GOOGLE_OAUTH_CLIENT_ID')
    expect(names).toContain('GITLAB_TOKEN')
    expect(names).not.toContain('GOOGLE_OAUTH_CLIENT_SECRET')
  }, 15000)

  it('the connection test starts the server without the secrets too', async () => {
    const result = await validateStdioMcpConnection({
      command: process.execPath,
      args: [FIXTURE, ...SECRET_NAMES, 'MCP_ENV_TEST_MARKER'],
      timeout: 8000,
    })
    expect(result.success).toBe(true)
    expect(result.tools).toEqual(['env', 'has_MCP_ENV_TEST_MARKER'])
  }, 15000)
})
