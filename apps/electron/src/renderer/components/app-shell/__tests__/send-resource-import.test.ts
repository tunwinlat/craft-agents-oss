import { describe, expect, it } from 'bun:test'
import { importResourceIntoTarget } from '../send-resource-import'

const bundle = { version: 1 } as any
const result = { sources: { imported: ['a'], skipped: [] } } as any

function fakeApi() {
  const calls: Array<{ fn: string; args: unknown[] }> = []
  return {
    calls,
    api: {
      importResources: async (...args: unknown[]) => { calls.push({ fn: 'importResources', args }); return result },
      importResourceToWorkspace: async (...args: unknown[]) => { calls.push({ fn: 'importResourceToWorkspace', args }); return result },
    } as any,
  }
}

describe('importResourceIntoTarget', () => {
  it('remote target: importResourceToWorkspace(targetId, bundle, mode) with no url/token', async () => {
    const { api, calls } = fakeApi()
    const target = { id: 'ws-remote', remoteServer: { url: 'wss://example.ts.net', token: 'secret', remoteWorkspaceId: 'rw' } }
    expect(await importResourceIntoTarget(api, target as any, bundle, 'skip')).toBe(result)
    expect(calls).toEqual([{ fn: 'importResourceToWorkspace', args: ['ws-remote', bundle, 'skip'] }])
    expect(JSON.stringify(calls)).not.toContain('secret')
    expect(JSON.stringify(calls)).not.toContain('example.ts.net')
  })

  it('local target: regular importResources RPC', async () => {
    const { api, calls } = fakeApi()
    await importResourceIntoTarget(api, { id: 'ws-local' } as any, bundle, 'skip')
    expect(calls).toEqual([{ fn: 'importResources', args: ['ws-local', bundle, 'skip'] }])
  })

  it('dialog source no longer references invokeOnServer or reads the remote token for import', async () => {
    const src = await Bun.file(new URL('../SendResourceToWorkspaceDialog.tsx', import.meta.url)).text()
    expect(src).not.toContain('invokeOnServer')
    expect(src).toContain('importResourceIntoTarget')
  })
})
