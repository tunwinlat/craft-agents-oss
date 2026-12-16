/**
 * One transport host per webContents: the connection a renderer's `electronAPI` talks through.
 *
 * It owns the TransportHandle (sockets, capability handlers), the push subscriptions the
 * renderer asked for, and the sign-in flows, and forwards events and connection state to that
 * one webContents. `dispose()` leaves nothing behind: no socket, no listener, no running flow.
 */

import { randomUUID } from 'node:crypto'
import {
  RENDERER_RPC,
  type RendererRpcReply,
  type RendererTransportInit,
  type RendererTransportStateUpdate,
} from '../../shared/renderer-transport'
import { RPC_INVOKE_CHANNELS, RPC_KNOWN_CHANNELS, RPC_LISTEN_CHANNELS } from './channel-allowlist'
import { createHostOAuth, type HostOAuth } from './oauth'
import type { TransportHandle, TransportLogger, WebContentsLike } from './types'

export interface HostOptions {
  webContents: WebContentsLike
  handle: TransportHandle
  openExternal: (url: string) => Promise<void>
  vcredist: () => { missing: boolean; downloadUrl?: string }
  log: TransportLogger
  /** Override in tests. */
  createOAuth?: (deps: Parameters<typeof createHostOAuth>[0]) => HostOAuth
}

export class RendererTransportHost {
  readonly id: string = randomUUID()
  readonly webContentsId: number
  readonly oauth: HostOAuth

  private readonly webContents: WebContentsLike
  private readonly handle: TransportHandle
  private readonly log: TransportLogger
  private readonly vcredist: HostOptions['vcredist']
  private readonly subscriptions = new Map<string, () => void>()
  private readonly cleanups: Array<() => void> = []
  private readonly abort = new AbortController()
  private lastUnavailable = ''
  private disposed = false
  /** Nothing is pushed until the preload has the host id (`initInfo()` is its reply). */
  private announced = false

  constructor(options: HostOptions) {
    this.webContents = options.webContents
    this.webContentsId = options.webContents.id
    this.handle = options.handle
    this.log = options.log
    this.vcredist = options.vcredist

    const client = this.handle.client
    this.oauth = (options.createOAuth ?? createHostOAuth)({
      invoke: (channel, ...args) => client.invoke(channel, ...args),
      openExternal: options.openExternal,
      signal: this.abort.signal,
    })

    // Mirror connection state (and what the server lacks) into the preload, and log remote
    // transitions where the terminal and main.log can see them.
    this.cleanups.push(client.onConnectionStateChanged((state) => {
      this.logTransition(state)
      this.pushState()
    }))
    // Availability can also change with a connection the routed client does not report
    this.cleanups.push(this.handle.onAvailabilityMayChange(() => this.pushState(false)))
  }

  /** What the preload needs to start. Never contains a token. */
  initInfo(): RendererTransportInit {
    this.announced = true
    this.lastUnavailable = this.unavailableChannels().join('\u0000')
    return {
      ok: true,
      hostId: this.id,
      isClientOnly: this.handle.isClientOnly,
      state: this.handle.client.getConnectionState(),
      unavailableChannels: this.unavailableChannels(),
      vcredist: this.vcredist(),
    }
  }

  async invoke(channel: string, args: unknown[]): Promise<RendererRpcReply> {
    if (this.disposed) return failure(new Error('Transport closed'))
    if (!RPC_INVOKE_CHANNELS.has(channel)) {
      this.log.warn(`[renderer-transport] Refused invoke on unlisted channel: ${String(channel).slice(0, 120)}`)
      return failure(new Error(`Channel not allowed: ${String(channel).slice(0, 120)}`), 'CHANNEL_NOT_ALLOWED')
    }
    try {
      return { ok: true, value: await this.handle.client.invoke(channel, ...args) }
    } catch (err) {
      return failure(err)
    }
  }

  subscribe(channel: string): boolean {
    if (this.disposed) return false
    if (!RPC_LISTEN_CHANNELS.has(channel)) {
      this.log.warn(`[renderer-transport] Refused subscription to unlisted channel: ${String(channel).slice(0, 120)}`)
      return false
    }
    if (this.subscriptions.has(channel)) return true
    this.subscriptions.set(channel, this.handle.client.on(channel, (...args: unknown[]) => {
      this.send(RENDERER_RPC.EVENT, this.id, channel, args)
    }))
    return true
  }

  unsubscribe(channel: string): void {
    const off = this.subscriptions.get(channel)
    if (!off) return
    this.subscriptions.delete(channel)
    off()
  }

  reconnect(): void {
    if (!this.disposed) this.handle.client.reconnectNow()
  }

  get subscribedChannels(): string[] {
    return [...this.subscriptions.keys()]
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.abort.abort()
    for (const off of this.subscriptions.values()) {
      try { off() } catch { /* already gone */ }
    }
    this.subscriptions.clear()
    for (const cleanup of this.cleanups.splice(0)) {
      try { cleanup() } catch { /* already gone */ }
    }
    try { this.handle.destroy() } catch (err) {
      this.log.warn('[renderer-transport] Error while closing a connection', err)
    }
  }

  // ── internals ─────────────────────────────────────────────────────────

  private unavailableChannels(): string[] {
    return RPC_KNOWN_CHANNELS.filter(channel => !this.handle.client.isChannelAvailable(channel))
  }

  /** `always` is false for availability-only nudges, which are skipped when nothing changed. */
  private pushState(always = true): void {
    if (this.disposed) return
    const unavailable = this.unavailableChannels()
    const key = unavailable.join('\u0000')
    if (!always && key === this.lastUnavailable) return
    this.lastUnavailable = key
    const update: RendererTransportStateUpdate = {
      state: this.handle.client.getConnectionState(),
      unavailableChannels: unavailable,
    }
    this.send(RENDERER_RPC.STATE, this.id, update)
  }

  private send(channel: string, ...args: unknown[]): void {
    if (this.disposed || !this.announced) return
    try {
      if (this.webContents.isDestroyed()) return
      this.webContents.send(channel, ...args)
    } catch (err) {
      // The page can be mid-navigation or gone; the host is disposed on destroy / re-init
      this.log.warn(`[renderer-transport] Could not deliver ${channel}`, err)
    }
  }

  private logTransition(state: ReturnType<TransportHandle['client']['getConnectionState']>): void {
    if (state.mode !== 'remote') return
    const context = {
      status: state.status,
      attempt: state.attempt,
      nextRetryInMs: state.nextRetryInMs,
      error: state.lastError,
      close: state.lastClose,
      url: state.url,
    }
    if (state.status === 'connected') {
      this.log.info(`[transport] connected to ${state.url}`, context)
    } else if (state.status === 'reconnecting') {
      const retry = state.nextRetryInMs != null ? ` retry in ${state.nextRetryInMs}ms` : ''
      this.log.warn(`[transport] reconnecting (attempt ${state.attempt})${retry} — ${describe(state)}`, context)
    } else if (state.status === 'failed' || state.status === 'disconnected') {
      this.log.error(`[transport] ${state.status} — ${describe(state)}`, context)
    }
  }
}

function describe(state: ReturnType<TransportHandle['client']['getConnectionState']>): string {
  const err = state.lastError
  if (err) return `${err.kind}${err.code ? ` [${err.code}]` : ''}: ${err.message}`
  if (state.lastClose?.code != null) {
    return `close ${state.lastClose.code}${state.lastClose.reason ? ` (${state.lastClose.reason})` : ''}`
  }
  return 'no additional details'
}

function failure(err: unknown, code?: string): RendererRpcReply<never> {
  const error = err instanceof Error ? err : new Error(String(err))
  const errorCode = (error as Error & { code?: unknown }).code
  return {
    ok: false,
    error: {
      message: error.message,
      name: error.name !== 'Error' ? error.name : undefined,
      code: code ?? (typeof errorCode === 'string' ? errorCode : undefined),
    },
  }
}
