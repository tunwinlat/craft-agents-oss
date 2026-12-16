import { expect, it, mock } from 'bun:test'
import type { RpcServer } from '@craft-agent/server-core/transport'
import { RemoteBrowserAuthorization } from '../remote-browser-authorization'
import { AUTHORIZE_REMOTE_BROWSER, remoteBrowserScope } from '../../shared/remote-browser'

const ctx = { clientId: 'local-viewer', workspaceId: 'local-mirror', webContentsId: 12 }
const scope = remoteBrowserScope('wss://example.com/socket', 'mirror-workspace')
const owner = `remote:${scope}:session`
const otherScope = remoteBrowserScope('wss://other.example.com/socket', 'mirror-workspace')
const otherOwner = `remote:${otherScope}:session`

function harness() {
  const auth = new RemoteBrowserAuthorization()
  const invokeClient = mock(async (_clientId: string, _channel: string, _nonce: string, _ids: string[]): Promise<unknown> => undefined)
  const server: RpcServer = {
    handle() {},
    push() {},
    invokeClient,
    hasClientCapability: (_clientId, capability) => capability === AUTHORIZE_REMOTE_BROWSER,
    findClientsWithCapability: () => [],
  }
  return { auth, invokeClient, server }
}

it('requires a proof from the correct Electron IPC sender', async () => {
  const { auth, invokeClient, server } = harness()
  invokeClient.mockResolvedValueOnce([owner])
  expect(await auth.authorize(server, ctx, [owner])).toEqual(new Set())

  invokeClient.mockImplementationOnce(async (_clientId, _channel, nonce, ids) => {
    auth.confirm(ctx.webContentsId + 1, nonce, ids)
  })
  expect(await auth.authorize(server, ctx, [owner])).toEqual(new Set())
})

it('accepts the scoped proof, ignores unrequested IDs, and refuses a replay', async () => {
  const { auth, invokeClient, server } = harness()
  let previousNonce = ''
  invokeClient.mockImplementationOnce(async (clientId, channel, nonce, ids) => {
    expect(clientId).toBe(ctx.clientId)
    expect(channel).toBe(AUTHORIZE_REMOTE_BROWSER)
    expect(ids).toEqual([owner])
    previousNonce = nonce
    auth.confirm(ctx.webContentsId, nonce, [owner, otherOwner, 'unknown'])
  })
  expect(await auth.authorize(server, ctx, [owner])).toEqual(new Set([owner]))

  invokeClient.mockImplementationOnce(async (_clientId, _channel, nonce) => {
    expect(nonce).not.toBe(previousNonce)
    auth.confirm(ctx.webContentsId, previousNonce, [owner])
  })
  expect(await auth.authorize(server, ctx, [owner])).toEqual(new Set())
})
