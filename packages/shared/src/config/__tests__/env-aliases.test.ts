import { describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  applyMuskegEnvAliases,
  formatMuskegEnvConflictWarning,
  type MutableEnv,
} from '../env-aliases.ts'
import {
  SERVER_SECRET_ENV_KEYS_ALL_FORMS,
  takeCraftServerSecretsFromEnv,
  withoutCraftServerSecrets,
} from '../server-secrets.ts'
import { applyMuskegEnvAliasesInline } from '../../interceptor-common.ts'

function muskegKeys(env: MutableEnv): string[] {
  return Object.keys(env).filter(key => key.startsWith('MUSKEG_'))
}

describe('applyMuskegEnvAliases', () => {
  it('leaves an env with only CRAFT_* untouched', () => {
    const env: MutableEnv = { CRAFT_RPC_PORT: '9100', PATH: '/usr/bin' }
    expect(applyMuskegEnvAliases(env)).toEqual({ applied: [], conflicts: [] })
    expect(env).toEqual({ CRAFT_RPC_PORT: '9100', PATH: '/usr/bin' })
  })

  it('copies a MUSKEG_* only value onto CRAFT_* and deletes the alias', () => {
    const env: MutableEnv = { MUSKEG_CONFIG_DIR: '/tmp/muskeg-config' }
    expect(applyMuskegEnvAliases(env)).toEqual({ applied: ['CRAFT_CONFIG_DIR'], conflicts: [] })
    expect(env).toEqual({ CRAFT_CONFIG_DIR: '/tmp/muskeg-config' })
  })

  it('fills an empty CRAFT_* from MUSKEG_*', () => {
    const env: MutableEnv = { CRAFT_RPC_HOST: '', MUSKEG_RPC_HOST: '127.0.0.1' }
    expect(applyMuskegEnvAliases(env).applied).toEqual(['CRAFT_RPC_HOST'])
    expect(env).toEqual({ CRAFT_RPC_HOST: '127.0.0.1' })
  })

  it('keeps CRAFT_* when both are set and differ, and reports the key name only', () => {
    const env: MutableEnv = { CRAFT_RPC_PORT: '9100', MUSKEG_RPC_PORT: '9200' }
    const result = applyMuskegEnvAliases(env)
    expect(result).toEqual({ applied: [], conflicts: ['CRAFT_RPC_PORT'] })
    expect(env).toEqual({ CRAFT_RPC_PORT: '9100' })
    const warning = formatMuskegEnvConflictWarning(result.conflicts)
    expect(warning).toContain('MUSKEG_RPC_PORT')
    expect(warning).not.toContain('9100')
    expect(warning).not.toContain('9200')
  })

  it('does not report a conflict when both hold the same value', () => {
    const env: MutableEnv = { CRAFT_RPC_PORT: '9100', MUSKEG_RPC_PORT: '9100' }
    expect(applyMuskegEnvAliases(env)).toEqual({ applied: [], conflicts: [] })
    expect(env).toEqual({ CRAFT_RPC_PORT: '9100' })
  })

  it('never lets an empty MUSKEG_* override or create anything', () => {
    const set: MutableEnv = { CRAFT_RPC_HOST: '0.0.0.0', MUSKEG_RPC_HOST: '' }
    applyMuskegEnvAliases(set)
    expect(set).toEqual({ CRAFT_RPC_HOST: '0.0.0.0' })

    const unset: MutableEnv = { MUSKEG_DEBUG: '' }
    applyMuskegEnvAliases(unset)
    expect(unset).toEqual({})
  })

  it('deletes every MUSKEG_* key, and ignores a bare MUSKEG_ prefix and unrelated names', () => {
    const env: MutableEnv = {
      MUSKEG_A: '1',
      MUSKEG_B: 'loses',
      CRAFT_B: 'keep',
      MUSKEG_: 'odd',
      MY_MUSKEG_X: 'other',
    }
    applyMuskegEnvAliases(env)
    expect(muskegKeys(env)).toEqual(['MUSKEG_'])
    expect(env.CRAFT_A).toBe('1')
    expect(env.CRAFT_B).toBe('keep')
    expect(env.CRAFT_).toBeUndefined()
    expect(env.MY_MUSKEG_X).toBe('other')
  })

  it('is idempotent', () => {
    const env: MutableEnv = { MUSKEG_RPC_PORT: '9200', MUSKEG_DEBUG: '1', CRAFT_RPC_PORT: '9100' }
    applyMuskegEnvAliases(env)
    const snapshot = { ...env }
    expect(applyMuskegEnvAliases(env)).toEqual({ applied: [], conflicts: [] })
    expect(env).toEqual(snapshot)
  })

  it('works on the live process.env', () => {
    const key = 'MUSKEG_ENV_ALIAS_TEST_ONLY'
    const target = 'CRAFT_ENV_ALIAS_TEST_ONLY'
    process.env[key] = 'from-muskeg'
    try {
      applyMuskegEnvAliases()
      expect(process.env[target]).toBe('from-muskeg')
      expect(key in process.env).toBe(false)
    } finally {
      delete process.env[key]
      delete process.env[target]
    }
  })

  it('cannot let a stray .env override what the CLI server spawner forces via CRAFT_*', () => {
    // Shape of apps/cli/src/server-spawner.ts: parent env (+ a .env Bun loaded) with forced CRAFT_ values.
    const env: MutableEnv = {
      MUSKEG_RPC_HOST: '0.0.0.0',
      MUSKEG_SERVER_TOKEN: 'synthetic-dotenv-token',
      MUSKEG_RPC_PORT: '9999',
      CRAFT_SERVER_TOKEN: 'synthetic-forced-token',
      CRAFT_RPC_PORT: '0',
      CRAFT_RPC_HOST: '127.0.0.1',
    }
    const result = applyMuskegEnvAliases(env)
    expect(env).toEqual({
      CRAFT_SERVER_TOKEN: 'synthetic-forced-token',
      CRAFT_RPC_PORT: '0',
      CRAFT_RPC_HOST: '127.0.0.1',
    })
    expect(result.conflicts.sort()).toEqual(['CRAFT_RPC_HOST', 'CRAFT_RPC_PORT', 'CRAFT_SERVER_TOKEN'])
  })

  it('runs first in a Bun entry, before Bun-loaded .env values can win (subprocess)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'muskeg-env-'))
    try {
      const applyModule = resolve(import.meta.dir, '../apply-env-aliases.ts')
      writeFileSync(join(dir, '.env'), 'MUSKEG_RPC_HOST=0.0.0.0\nMUSKEG_SERVER_TOKEN=synthetic-dotenv-token\nMUSKEG_CONFIG_DIR=/tmp/from-dotenv\n')
      writeFileSync(
        join(dir, 'entry.ts'),
        `import ${JSON.stringify(applyModule)}\n` +
        `const pick = (k: string) => process.env[k] ?? null\n` +
        `console.log(JSON.stringify({ host: pick('CRAFT_RPC_HOST'), token: pick('CRAFT_SERVER_TOKEN'), dir: pick('CRAFT_CONFIG_DIR'), muskeg: Object.keys(process.env).filter(k => k.startsWith('MUSKEG_')) }))\n`,
      )
      const { CRAFT_RPC_HOST: _a, CRAFT_SERVER_TOKEN: _b, CRAFT_CONFIG_DIR: _c, ...base } = process.env
      const child = spawnSync(process.execPath, ['run', join(dir, 'entry.ts')], {
        cwd: dir,
        env: { ...base, CRAFT_RPC_HOST: '127.0.0.1', CRAFT_SERVER_TOKEN: 'synthetic-forced-token' },
        encoding: 'utf8',
      })
      expect(child.status).toBe(0)
      const out = JSON.parse(child.stdout.trim().split('\n').pop()!)
      expect(out).toEqual({ host: '127.0.0.1', token: 'synthetic-forced-token', dir: '/tmp/from-dotenv', muskeg: [] })
      expect(child.stderr).toContain('MUSKEG_RPC_HOST')
      expect(child.stderr).not.toContain('synthetic-')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('lets the server secret stripper take a secret given only as MUSKEG_*', () => {
    const env: MutableEnv = {
      MUSKEG_SERVER_TOKEN: 'secret-token-value',
      MUSKEG_WEBUI_PASSWORD: 'secret-password',
      PATH: '/usr/bin',
    }
    applyMuskegEnvAliases(env)
    const secrets = takeCraftServerSecretsFromEnv(env as NodeJS.ProcessEnv)
    expect(secrets.CRAFT_SERVER_TOKEN).toBe('secret-token-value')
    expect(secrets.CRAFT_WEBUI_PASSWORD).toBe('secret-password')
    expect(JSON.stringify(env)).not.toContain('secret-')
    expect(env).toEqual({ PATH: '/usr/bin' })
  })
})

describe('server secret filters cover CRAFT_, MUSKEG_ and _FILE forms', () => {
  it('lists every form', () => {
    for (const base of ['SERVER_TOKEN', 'WEBUI_PASSWORD', 'WEBUI_SESSION_SECRET']) {
      for (const name of [`CRAFT_${base}`, `CRAFT_${base}_FILE`, `MUSKEG_${base}`, `MUSKEG_${base}_FILE`]) {
        expect(SERVER_SECRET_ENV_KEYS_ALL_FORMS).toContain(name)
      }
    }
  })

  it('withoutCraftServerSecrets strips both forms even if the alias layer never ran', () => {
    const env = Object.fromEntries(SERVER_SECRET_ENV_KEYS_ALL_FORMS.map(k => [k, 'secret-x']))
    expect(withoutCraftServerSecrets({ ...env, PATH: '/usr/bin' })).toEqual({ PATH: '/usr/bin' })
  })

  it('takeCraftServerSecretsFromEnv removes leftover MUSKEG_ forms', () => {
    const env: NodeJS.ProcessEnv = { CRAFT_SERVER_TOKEN: 'secret-a', MUSKEG_SERVER_TOKEN: 'secret-b', PATH: '/usr/bin' }
    expect(takeCraftServerSecretsFromEnv(env)).toEqual({ CRAFT_SERVER_TOKEN: 'secret-a' })
    expect(env).toEqual({ PATH: '/usr/bin' })
  })
})

describe('applyMuskegEnvAliasesInline (interceptor copy)', () => {
  const cases: MutableEnv[] = [
    { CRAFT_RPC_PORT: '9100' },
    { MUSKEG_CONFIG_DIR: '/tmp/x' },
    { CRAFT_RPC_PORT: '9100', MUSKEG_RPC_PORT: '9200' },
    { CRAFT_RPC_HOST: '', MUSKEG_RPC_HOST: '127.0.0.1' },
    { CRAFT_RPC_HOST: '0.0.0.0', MUSKEG_RPC_HOST: '' },
    { MUSKEG_DEBUG: '' },
    { MUSKEG_: 'odd', MY_MUSKEG_X: 'other', MUSKEG_A: '1' },
  ]

  for (const input of cases) {
    it(`matches the canonical module for ${JSON.stringify(input)}`, () => {
      const canonical = { ...input }
      const inline = { ...input }
      applyMuskegEnvAliases(canonical)
      applyMuskegEnvAliasesInline(inline)
      expect(inline).toEqual(canonical)
    })
  }
})
