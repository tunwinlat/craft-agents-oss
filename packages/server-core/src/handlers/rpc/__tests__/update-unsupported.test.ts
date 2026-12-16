import { describe, expect, it } from 'bun:test'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import { getAppVersion } from '@craft-agent/shared/version'
import type { RpcServer } from '@craft-agent/server-core/transport'
import { registerUnsupportedUpdateHandlers, UNSUPPORTED_UPDATE_HANDLED_CHANNELS } from '../system'

function collect() {
  const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>()
  const server = {
    handle: (channel: string, fn: (...args: unknown[]) => Promise<unknown>) => {
      if (handlers.has(channel)) throw new Error(`duplicate ${channel}`)
      handlers.set(channel, fn)
    },
  } as unknown as RpcServer
  registerUnsupportedUpdateHandlers(server)
  return handlers
}

describe('server-only / web update handlers', () => {
  it('registers exactly the update RPC channels', () => {
    expect([...collect().keys()].sort()).toEqual([...UNSUPPORTED_UPDATE_HANDLED_CHANNELS].sort())
  })

  it('check and getInfo report unsupported (web) without checking', async () => {
    const h = collect()
    for (const ch of [RPC_CHANNELS.update.CHECK, RPC_CHANNELS.update.GET_INFO]) {
      expect(await h.get(ch)!({})).toEqual({
        available: false,
        currentVersion: getAppVersion(),
        latestVersion: null,
        downloadState: 'idle',
        downloadProgress: 0,
        checking: false,
        updatesSupported: false,
        unsupportedReason: 'web',
      })
    }
  })

  it('install rejects; dismiss is a no-op; getDismissed is null', async () => {
    const h = collect()
    await expect(h.get(RPC_CHANNELS.update.INSTALL)!({})).rejects.toThrow('not supported')
    expect(await h.get(RPC_CHANNELS.update.DISMISS)!({}, '1.0.2')).toBeUndefined()
    expect(await h.get(RPC_CHANNELS.update.GET_DISMISSED)!({})).toBeNull()
  })

  it('setAutoCheck changes nothing and still reports unsupported (web)', async () => {
    const h = collect()
    expect(await h.get(RPC_CHANNELS.update.SET_AUTO_CHECK)!({}, true)).toMatchObject({
      updatesSupported: false,
      unsupportedReason: 'web',
      checking: false,
    })
  })
})
