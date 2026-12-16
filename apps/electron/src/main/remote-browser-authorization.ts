import { randomUUID } from 'node:crypto'
import type { RequestContext, RpcServer } from '@craft-agent/server-core/transport'
import { AUTHORIZE_REMOTE_BROWSER } from '../shared/remote-browser'

type PendingAuthorization = {
  senderId: number
  requested: Set<string>
  allowed?: Set<string>
}

export class RemoteBrowserAuthorization {
  private readonly pending = new Map<string, PendingAuthorization>()

  /** Only the isolated preload can deliver a proof through Electron IPC. */
  confirm(senderId: number, nonce: string, ownerIds: string[]): void {
    const request = this.pending.get(nonce)
    if (!request || request.senderId !== senderId || request.allowed || !Array.isArray(ownerIds)) return
    request.allowed = new Set(ownerIds.filter(id => request.requested.has(id)))
  }

  async authorize(server: RpcServer, ctx: RequestContext, ownerIds: string[]): Promise<ReadonlySet<string>> {
    if (ownerIds.length === 0 || ctx.webContentsId === null ||
        !server.hasClientCapability(ctx.clientId, AUTHORIZE_REMOTE_BROWSER)) return new Set()

    const nonce = randomUUID()
    const request: PendingAuthorization = { senderId: ctx.webContentsId, requested: new Set(ownerIds) }
    this.pending.set(nonce, request)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const replied = await Promise.race([
        server.invokeClient(ctx.clientId, AUTHORIZE_REMOTE_BROWSER, nonce, ownerIds).then(() => true),
        new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), 3_000) }),
      ])
      return replied ? request.allowed ?? new Set() : new Set()
    } catch {
      return new Set()
    } finally {
      clearTimeout(timer)
      this.pending.delete(nonce)
    }
  }
}
