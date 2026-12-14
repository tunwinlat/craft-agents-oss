/**
 * Craft server secrets never reach the processes the server starts: agents run shell commands, so
 * anything in their environment a prompt-injected page or file can make them print.
 */
import { afterEach, describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CRAFT_SERVER_SECRET_ENV_KEYS,
  takeCraftServerSecretsFromEnv,
  withoutCraftServerSecrets,
} from '../server-secrets.ts'

const original = Object.fromEntries(CRAFT_SERVER_SECRET_ENV_KEYS.map((key) => [key, process.env[key]]))

afterEach(() => {
  for (const [key, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
})

describe('withoutCraftServerSecrets', () => {
  it('drops every server secret and keeps everything else', () => {
    const env = withoutCraftServerSecrets({
      PATH: '/usr/bin',
      HOME: '/home/u',
      CRAFT_SERVER_TOKEN: 'token',
      CRAFT_WEBUI_PASSWORD: 'password',
      CRAFT_WEBUI_SESSION_SECRET: 'session-secret',
      CRAFT_WORKSPACE_PATH: '/ws',
    })
    expect(env).toEqual({ PATH: '/usr/bin', HOME: '/home/u', CRAFT_WORKSPACE_PATH: '/ws' })
  })

  it('does not modify its input', () => {
    const input = { CRAFT_SERVER_TOKEN: 'token' }
    withoutCraftServerSecrets(input)
    expect(input).toEqual({ CRAFT_SERVER_TOKEN: 'token' })
  })
})

describe('takeCraftServerSecretsFromEnv', () => {
  it('returns the secrets and removes them from the environment', () => {
    const env: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      CRAFT_SERVER_TOKEN: 'token',
      CRAFT_WEBUI_PASSWORD: 'password',
      CRAFT_WEBUI_SESSION_SECRET: '',
    }
    expect(takeCraftServerSecretsFromEnv(env)).toEqual({ CRAFT_SERVER_TOKEN: 'token', CRAFT_WEBUI_PASSWORD: 'password' })
    expect(env).toEqual({ PATH: '/usr/bin' })
  })

  it('reads a secret from <NAME>_FILE or a systemd credential, preferring the variable', () => {
    const dir = mkdtempSync(join(tmpdir(), 'craft-secrets-'))
    try {
      writeFileSync(join(dir, 'token'), 'token-from-file\n')
      writeFileSync(join(dir, 'CRAFT_WEBUI_PASSWORD'), 'password-from-credential\n')
      const env: NodeJS.ProcessEnv = {
        CRAFT_SERVER_TOKEN_FILE: join(dir, 'token'),
        CRAFT_WEBUI_SESSION_SECRET: 'session-from-env',
        CREDENTIALS_DIRECTORY: dir,
      }
      expect(takeCraftServerSecretsFromEnv(env)).toEqual({
        CRAFT_SERVER_TOKEN: 'token-from-file',
        CRAFT_WEBUI_PASSWORD: 'password-from-credential',
        CRAFT_WEBUI_SESSION_SECRET: 'session-from-env',
      })
      expect(env).toEqual({ CREDENTIALS_DIRECTORY: dir })
      expect(takeCraftServerSecretsFromEnv({ CRAFT_SERVER_TOKEN: 'env', CRAFT_SERVER_TOKEN_FILE: join(dir, 'token') }))
        .toEqual({ CRAFT_SERVER_TOKEN: 'env' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reads systemd credentials only under the CRAFT_ name', () => {
    const dir = mkdtempSync(join(tmpdir(), 'craft-secrets-'))
    try {
      writeFileSync(join(dir, 'MUSKEG_SERVER_TOKEN'), 'token-from-muskeg-credential\n')
      expect(takeCraftServerSecretsFromEnv({ CREDENTIALS_DIRECTORY: dir })).toEqual({})
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('fails loudly when an explicitly named secret file cannot be read', () => {
    expect(() => takeCraftServerSecretsFromEnv({ CRAFT_SERVER_TOKEN_FILE: '/nonexistent/craft-token' }))
      .toThrow('CRAFT_SERVER_TOKEN_FILE')
  })
})

/**
 * What an agent's `env` would print, in a fresh process whose OS environment is controlled here
 * (this test runner may itself have inherited the variables).
 */
describe('processes started after the secrets are taken', () => {
  const TOKEN = 'server-token-from-the-service-environment'
  const PASSWORD = 'webui-password-from-the-service-environment'
  const childScript = (spawnKind: 'async' | 'explicit-env' | 'sync') => `
    import { spawn, spawnSync } from 'node:child_process'
    import { takeCraftServerSecretsFromEnv } from ${JSON.stringify(join(import.meta.dir, '..', 'server-secrets.ts'))}
    const secrets = takeCraftServerSecretsFromEnv()
    if (secrets.CRAFT_SERVER_TOKEN !== ${JSON.stringify(TOKEN)}) throw new Error('token not read')
    let out = ''
    if (${JSON.stringify(spawnKind)} === 'sync') {
      out = spawnSync('env', { encoding: 'utf8' }).stdout
    } else {
      const child = spawn('env', ${JSON.stringify(spawnKind)} === 'explicit-env' ? { env: { ...process.env } } : {})
      child.stdout.on('data', (d) => { out += d })
      await new Promise((resolve) => child.on('close', resolve))
    }
    process.stdout.write(out)
  `

  function runChild(spawnKind: 'async' | 'explicit-env' | 'sync', extraEnv: Record<string, string>): string {
    const base = withoutCraftServerSecrets(process.env)
    const result = spawnSync(process.execPath, ['-e', childScript(spawnKind)], {
      encoding: 'utf8',
      env: { ...base, ...extraEnv },
    })
    expect(result.stderr).toBe('')
    expect(result.status).toBe(0)
    return result.stdout
  }

  function expectClean(output: string): void {
    expect(output).toContain('PATH=')
    expect(output).not.toMatch(/^CRAFT_(SERVER_TOKEN|WEBUI_PASSWORD|WEBUI_SESSION_SECRET)=/m)
    expect(output).not.toContain(TOKEN)
    expect(output).not.toContain(PASSWORD)
  }

  it('keeps environment-supplied secrets out of async and explicit-env spawns', () => {
    const env = { CRAFT_SERVER_TOKEN: TOKEN, CRAFT_WEBUI_PASSWORD: PASSWORD }
    expectClean(runChild('async', env))
    expectClean(runChild('explicit-env', env))
  })

  it('keeps file-supplied secrets out of every spawn, synchronous ones included', () => {
    const dir = mkdtempSync(join(tmpdir(), 'craft-secrets-'))
    try {
      writeFileSync(join(dir, 'token'), TOKEN)
      writeFileSync(join(dir, 'CRAFT_WEBUI_PASSWORD'), PASSWORD)
      const env = { CRAFT_SERVER_TOKEN_FILE: join(dir, 'token'), CREDENTIALS_DIRECTORY: dir }
      for (const kind of ['async', 'explicit-env', 'sync'] as const) expectClean(runChild(kind, env))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
