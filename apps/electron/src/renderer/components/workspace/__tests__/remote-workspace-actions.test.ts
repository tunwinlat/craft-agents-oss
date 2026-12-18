import { describe, expect, it } from 'bun:test'
import { createWorkspaceOnRemoteServer } from '../remote-workspace-actions'

describe('createWorkspaceOnRemoteServer', () => {
  it('uses the typed createRemoteWorkspace operation with url, token and name', async () => {
    const calls: unknown[] = []
    const api = {
      createRemoteWorkspace: async (p: unknown) => { calls.push(p); return { id: 'remote-1', name: 'Team' } },
    }
    const created = await createWorkspaceOnRemoteServer(api as any, 'wss://example.ts.net:9100', 'tok', 'Team')
    expect(created).toEqual({ id: 'remote-1', name: 'Team' })
    expect(calls).toEqual([{ url: 'wss://example.ts.net:9100', token: 'tok', name: 'Team' }])
  })

  it('never reaches for a generic invokeOnServer, even if one is present', async () => {
    let generic = 0
    const api = {
      invokeOnServer: async () => { generic++; return {} },
      createRemoteWorkspace: async () => ({ id: 'r', name: 'n' }),
    }
    await createWorkspaceOnRemoteServer(api as any, 'ws://192.168.1.100:9100', 't', 'n')
    expect(generic).toBe(0)
  })

  it('propagates main-process rejections (bad URL) so the form can show them', async () => {
    const api = { createRemoteWorkspace: async () => { throw new Error('Invalid server URL') } }
    await expect(createWorkspaceOnRemoteServer(api as any, 'http://x', 't', 'n')).rejects.toThrow('Invalid server URL')
  })

  it('component source no longer references invokeOnServer', async () => {
    const src = await Bun.file(new URL('../AddWorkspaceStep_ConnectRemote.tsx', import.meta.url)).text()
    expect(src).not.toContain('invokeOnServer')
    expect(src).toContain('createWorkspaceOnRemoteServer')
  })
})
