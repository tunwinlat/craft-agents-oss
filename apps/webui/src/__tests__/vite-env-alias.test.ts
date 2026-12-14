import { describe, expect, it } from 'bun:test'
import { applyMuskegEnvAliases } from '../../vite-env-alias'

describe('applyMuskegEnvAliases', () => {
  it('leaves a build that sets only Craft names unchanged', () => {
    const env = { VITE_CRAFT_WEBUI_SAME_ORIGIN: 'true', CRAFT_RPC_PORT: '9200', PATH: '/usr/bin' }
    applyMuskegEnvAliases(env)
    expect(env).toEqual({ VITE_CRAFT_WEBUI_SAME_ORIGIN: 'true', CRAFT_RPC_PORT: '9200', PATH: '/usr/bin' })
  })

  it('maps Muskeg names to Craft names and drops the Muskeg copy', () => {
    const env: Record<string, string | undefined> = { VITE_MUSKEG_WEBUI_SAME_ORIGIN: 'true', MUSKEG_RPC_PORT: '9201' }
    applyMuskegEnvAliases(env)
    expect(env).toEqual({ VITE_CRAFT_WEBUI_SAME_ORIGIN: 'true', CRAFT_RPC_PORT: '9201' })
  })

  it('prefers the Muskeg name when both are set', () => {
    const env: Record<string, string | undefined> = {
      VITE_CRAFT_WEBUI_SAME_ORIGIN: 'false',
      VITE_MUSKEG_WEBUI_SAME_ORIGIN: 'true',
      CRAFT_RPC_PORT: '9100',
      MUSKEG_RPC_PORT: '9202',
    }
    applyMuskegEnvAliases(env)
    expect(env).toEqual({ VITE_CRAFT_WEBUI_SAME_ORIGIN: 'true', CRAFT_RPC_PORT: '9202' })
  })

  it('ignores names that only contain MUSKEG', () => {
    const env = { MY_MUSKEG_FLAG: '1', VITE_MY_MUSKEG: '2' }
    applyMuskegEnvAliases(env)
    expect(env).toEqual({ MY_MUSKEG_FLAG: '1', VITE_MY_MUSKEG: '2' })
  })
})
