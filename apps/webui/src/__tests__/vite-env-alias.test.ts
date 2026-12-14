import { describe, expect, it } from 'bun:test'
import { applyMuskegEnvAliases } from '../../vite-env-alias'

function run(env: Record<string, string | undefined>) {
  const warnings: string[] = []
  applyMuskegEnvAliases(env, message => warnings.push(message))
  return warnings
}

describe('applyMuskegEnvAliases', () => {
  it('leaves a build that sets only Craft names unchanged', () => {
    const env = { VITE_CRAFT_WEBUI_SAME_ORIGIN: 'true', CRAFT_RPC_PORT: '9200', PATH: '/usr/bin' }
    expect(run(env)).toEqual([])
    expect(env).toEqual({ VITE_CRAFT_WEBUI_SAME_ORIGIN: 'true', CRAFT_RPC_PORT: '9200', PATH: '/usr/bin' })
  })

  it('maps Muskeg names to unset Craft names and drops the Muskeg copy', () => {
    const env: Record<string, string | undefined> = { VITE_MUSKEG_WEBUI_SAME_ORIGIN: 'true', MUSKEG_RPC_PORT: '9201' }
    expect(run(env)).toEqual([])
    expect(env).toEqual({ VITE_CRAFT_WEBUI_SAME_ORIGIN: 'true', CRAFT_RPC_PORT: '9201' })
  })

  it('fills an empty Craft name', () => {
    const env: Record<string, string | undefined> = { CRAFT_RPC_PORT: '', MUSKEG_RPC_PORT: '9202' }
    expect(run(env)).toEqual([])
    expect(env).toEqual({ CRAFT_RPC_PORT: '9202' })
  })

  it('keeps the Craft name on conflict and warns with the key, never the value', () => {
    const env: Record<string, string | undefined> = {
      VITE_CRAFT_WEBUI_SAME_ORIGIN: 'false',
      VITE_MUSKEG_WEBUI_SAME_ORIGIN: 'true',
      CRAFT_RPC_PORT: '9100',
      MUSKEG_RPC_PORT: 'secret-looking-9203',
    }
    const warnings = run(env)
    expect(env).toEqual({ VITE_CRAFT_WEBUI_SAME_ORIGIN: 'false', CRAFT_RPC_PORT: '9100' })
    expect(warnings).toHaveLength(2)
    expect(warnings.some(w => w.includes('MUSKEG_RPC_PORT') && w.includes('CRAFT_RPC_PORT'))).toBe(true)
    expect(warnings.some(w => w.includes('VITE_MUSKEG_WEBUI_SAME_ORIGIN'))).toBe(true)
    for (const w of warnings) {
      expect(w).not.toContain('secret-looking-9203')
      expect(w).not.toContain('9100')
    }
  })

  it('does not warn when both names hold the same value', () => {
    const env: Record<string, string | undefined> = { CRAFT_RPC_PORT: '9100', MUSKEG_RPC_PORT: '9100' }
    expect(run(env)).toEqual([])
    expect(env).toEqual({ CRAFT_RPC_PORT: '9100' })
  })

  it('never lets an empty Muskeg value override or clear a Craft name', () => {
    const env: Record<string, string | undefined> = { CRAFT_RPC_PORT: '9100', MUSKEG_RPC_PORT: '', MUSKEG_DEBUG: '' }
    expect(run(env)).toEqual([])
    expect(env).toEqual({ CRAFT_RPC_PORT: '9100' })
  })

  it('ignores names that only contain MUSKEG', () => {
    const env = { MY_MUSKEG_FLAG: '1', VITE_MY_MUSKEG: '2' }
    expect(run(env)).toEqual([])
    expect(env).toEqual({ MY_MUSKEG_FLAG: '1', VITE_MY_MUSKEG: '2' })
  })
})
