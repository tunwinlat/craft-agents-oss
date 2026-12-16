import { describe, expect, it, mock } from 'bun:test'
import {
  CLIENT_BROWSER_INVOKE,
  CLIENT_CONFIRM_DIALOG,
  CLIENT_OPEN_EXTERNAL,
  CLIENT_OPEN_FILE_DIALOG,
  CLIENT_OPEN_PATH,
  CLIENT_SHOW_IN_FOLDER,
} from '@craft-agent/server-core/transport'
import { createHash } from 'node:crypto'
import { remoteBrowserScope } from '../../../shared/remote-browser'
import {
  registerBaseCapabilities,
  registerRemoteBrowserInvoke,
  registerRemoteBrowserAuthorization,
  type CapabilityDeps,
} from '../capabilities'
import { FakeClient } from './fakes'

function deps(overrides: Partial<CapabilityDeps> = {}) {
  const value: CapabilityDeps = {
    openExternal: mock(async (_url: string) => {}),
    openPath: mock(async (_path: string) => ''),
    showItemInFolder: mock((_path: string) => {}),
    showMessageBox: mock(async (_id: number, _spec: unknown) => ({ response: 1 })),
    showOpenDialog: mock(async (_id: number, _spec: unknown) => ({ canceled: false, filePaths: ['/tmp/a'] })),
    dispatchBrowserCapability: mock(async (_req: unknown, _scope: string) => 'dispatched'),
    confirmRemoteBrowserAuthorization: mock((_id: number, _nonce: string, _owners: string[]) => {}),
    warn: mock(() => {}),
    ...overrides,
  }
  return value
}

function base(d = deps(), webContentsId = 7) {
  const client = new FakeClient()
  registerBaseCapabilities(client, webContentsId, d)
  const call = (channel: string, ...args: unknown[]) => client.capabilities.get(channel)!(...args)
  return { client, d, call }
}

describe('base capabilities', () => {
  it('registers every capability a local client advertises, except the browser one', () => {
    const { client } = base()
    expect([...client.capabilities.keys()].sort()).toEqual([
      CLIENT_CONFIRM_DIALOG, CLIENT_OPEN_EXTERNAL, CLIENT_OPEN_FILE_DIALOG, CLIENT_OPEN_PATH, CLIENT_SHOW_IN_FOLDER,
    ].sort())
  })

  it('opens web URLs and app deep links', async () => {
    const { d, call } = base()
    await call(CLIENT_OPEN_EXTERNAL, 'https://example.com/auth?x=1')
    await call(CLIENT_OPEN_EXTERNAL, 'obsidian://open?vault=x')
    expect((d.openExternal as any).mock.calls.map((c: unknown[]) => c[0])).toEqual(['https://example.com/auth?x=1', 'obsidian://open?vault=x'])
  })

  it('refuses dangerous schemes a server might ask for', async () => {
    const { d, call } = base()
    for (const url of [
      'javascript:alert(1)', 'file:///etc/passwd', 'data:text/html,<script>1</script>', 'not a url', '',
      'ms-msdt:/id PCWDiagnostic', 'search-ms:query=x', 'smb://evil.example/share', 'ms-officecmd:{}', 'MS-MSDT:/id x',
    ]) {
      await expect(call(CLIENT_OPEN_EXTERNAL, url)).rejects.toThrow()
    }
    await expect(call(CLIENT_OPEN_EXTERNAL, { toString: () => 'https://example.com' })).rejects.toThrow('Invalid URL')
    expect(d.openExternal).not.toHaveBeenCalled()
  })

  it('openPath returns the OS error as { error }, and nothing when it opened', async () => {
    const { d, call } = base()
    expect(await call(CLIENT_OPEN_PATH, '/tmp/a.txt')).toEqual({ error: undefined })
    ;(d.openPath as any).mockImplementationOnce(async () => 'Failed to open')
    expect(await call(CLIENT_OPEN_PATH, '/tmp/missing')).toEqual({ error: 'Failed to open' })
    await expect(call(CLIENT_OPEN_PATH, 5)).rejects.toThrow('Invalid path')
  })

  it('showItemInFolder validates its argument', async () => {
    const { d, call } = base()
    await call(CLIENT_SHOW_IN_FOLDER, '/tmp/a.txt')
    expect(d.showItemInFolder).toHaveBeenCalledWith('/tmp/a.txt')
    expect(() => call(CLIENT_SHOW_IN_FOLDER, null)).toThrow('Invalid path')
  })

  it('shows dialogs against the owning window and returns their result', async () => {
    const { d, call } = base(deps(), 42)
    const spec = { title: 't', message: 'm', buttons: ['Yes', 'No'] }
    expect(await call(CLIENT_CONFIRM_DIALOG, spec)).toEqual({ response: 1 })
    expect((d.showMessageBox as any).mock.calls[0]).toEqual([42, spec])
    expect(await call(CLIENT_OPEN_FILE_DIALOG, { title: 'pick' })).toEqual({ canceled: false, filePaths: ['/tmp/a'] })
    expect((d.showOpenDialog as any).mock.calls[0]).toEqual([42, { title: 'pick' }])
    await expect(call(CLIENT_CONFIRM_DIALOG, 'nope')).rejects.toThrow('Invalid dialog spec')
    await expect(call(CLIENT_OPEN_FILE_DIALOG, [1])).rejects.toThrow('Invalid dialog spec')
  })
})

describe('remote browser capability', () => {
  const url = 'https://example.ts.net:9000'
  const req = { v: 1, workspaceId: 'remote-ws', sessionId: 's1', method: 'listInstances', args: [] }

  it('dispatches with a scope derived from the server URL and workspace, not from the request', async () => {
    const d = deps()
    const client = new FakeClient()
    registerRemoteBrowserInvoke(client, url, 'remote-ws', d)
    const handler = client.capabilities.get(CLIENT_BROWSER_INVOKE)!
    expect(await handler({ ...req, scope: 'f'.repeat(64) })).toBe('dispatched')
    const expected = createHash('sha256').update(JSON.stringify([new URL(url).href, 'remote-ws'])).digest('hex')
    expect(remoteBrowserScope(url, 'remote-ws')).toBe(expected)
    expect((d.dispatchBrowserCapability as any).mock.calls[0][1]).toBe(expected)
  })

  it('ignores requests for another workspace or without one', async () => {
    const d = deps()
    const client = new FakeClient()
    registerRemoteBrowserInvoke(client, url, 'remote-ws', d)
    const handler = client.capabilities.get(CLIENT_BROWSER_INVOKE)!
    expect(await handler({ ...req, workspaceId: 'someone-else' })).toBeUndefined()
    expect(await handler({ ...req, workspaceId: '' })).toBeUndefined()
    expect(await handler(undefined)).toBeUndefined()
    expect(d.dispatchBrowserCapability).not.toHaveBeenCalled()
  })
})

describe('remote browser authorization', () => {
  const scope = remoteBrowserScope('wss://remote.example.com', 'remote-ws')
  const owner = (sessionId: string, s = scope) => `remote:${s}:${sessionId}`

  function routedWith(state: 'connected' | 'connecting' = 'connected', granted: string[] = ['s1']) {
    const remoteClient = new FakeClient()
    remoteClient.state = { mode: 'remote', status: state, url: 'wss://remote.example.com', attempt: 0, updatedAt: 0 }
    remoteClient.invokeImpl = () => granted
    const routed = {
      getRemoteWorkspaceConnection: () => ({ client: remoteClient, workspaceId: 'remote-ws' }),
    }
    const local = new FakeClient()
    const d = deps()
    registerRemoteBrowserAuthorization(local, routed as never, 11, d)
    return { handler: local.capabilities.get('client:browser:authorize')!, remoteClient, d }
  }

  it('confirms to main under this window\'s id, only for owners the remote server grants', async () => {
    const { handler, d } = routedWith('connected', ['s1'])
    await handler('nonce-1', [owner('s1'), owner('s2'), owner('s3', 'a'.repeat(64))])
    expect(d.confirmRemoteBrowserAuthorization).toHaveBeenCalledWith(11, 'nonce-1', [owner('s1')])
  })

  it('does nothing when the remote workspace is not connected or no owner matches its scope', async () => {
    const offline = routedWith('connecting')
    await offline.handler('n', [owner('s1')])
    expect(offline.d.confirmRemoteBrowserAuthorization).not.toHaveBeenCalled()
    const foreign = routedWith('connected')
    await foreign.handler('n', [owner('s1', 'b'.repeat(64))])
    expect(foreign.d.confirmRemoteBrowserAuthorization).not.toHaveBeenCalled()
  })
})
