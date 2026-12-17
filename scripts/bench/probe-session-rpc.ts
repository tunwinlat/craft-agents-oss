#!/usr/bin/env bun
/**
 * Wire probe for a throwaway server (see make-long-session.ts): connects over WebSocket with the RPC
 * handshake, calls `sessions:getMessages` for each session id and reports the frame size and a
 * per-category split of the payload, plus the server's RSS/heap before and after (read from the
 * server's /proc entry by pid when given, since the RPC surface does not expose process memory).
 *
 *   bun scripts/bench/probe-session-rpc.ts --url ws://127.0.0.1:9310 --token TOKEN \
 *     --workspace bench-ws-0001 --sessions 261201-bench-0100,261201-bench-0400 [--pid 1234] [--reconnect] [--list]
 *
 * `--reconnect` additionally drops the socket and reconnects with `reconnectClientId`/`lastSeq`, and
 * reports how many bytes the server sends in reply (replay of buffered events vs. nothing).
 */

import { readFileSync } from 'node:fs'

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (!a.startsWith('--')) continue
    const next = argv[i + 1]
    if (next === undefined || next.startsWith('--')) out[a.slice(2)] = 'true'
    else { out[a.slice(2)] = next; i++ }
  }
  return out
}
const args = parseArgs(process.argv.slice(2))
const URL_ = args.url ?? 'ws://127.0.0.1:9310'
const TOKEN = args.token ?? ''
const WORKSPACE = args.workspace ?? 'bench-ws-0001'
const SESSIONS = (args.sessions ?? '').split(',').filter(Boolean)
const PID = args.pid ? Number(args.pid) : undefined

const mb = (n: number) => (n / 1048576).toFixed(2) + ' MB'

function procMem(pid: number): { rssMB: number } {
  const status = readFileSync(`/proc/${pid}/status`, 'utf8')
  const rss = Number(/VmRSS:\s+(\d+) kB/.exec(status)?.[1] ?? 0)
  return { rssMB: rss / 1024 }
}

interface Conn {
  ws: WebSocket
  clientId: string
  lastSeq: number
  frames: Array<{ bytes: number; type: string; channel?: string }>
  call: (channel: string, ...args: unknown[]) => Promise<{ result: unknown; bytes: number }>
  close: () => void
}

function connect(reconnect?: { clientId: string; lastSeq: number }): Promise<Conn & { ack: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(URL_)
    const frames: Conn['frames'] = []
    const pending = new Map<string, (env: Record<string, unknown>, bytes: number) => void>()
    let lastSeq = 0
    let ack: Record<string, unknown> | null = null
    ws.onopen = () => ws.send(JSON.stringify({
      id: crypto.randomUUID(), type: 'handshake', protocolVersion: '1.0', workspaceId: WORKSPACE, token: TOKEN,
      reconnectClientId: reconnect?.clientId, lastSeq: reconnect?.lastSeq,
    }))
    ws.onerror = e => reject(new Error(`ws error: ${String((e as ErrorEvent).message ?? e)}`))
    ws.onmessage = ev => {
      const raw = typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data as ArrayBuffer).toString('utf8')
      const bytes = Buffer.byteLength(raw)
      const env = JSON.parse(raw) as Record<string, unknown>
      frames.push({ bytes, type: String(env.type), channel: env.channel as string | undefined })
      if (typeof env.seq === 'number') lastSeq = Math.max(lastSeq, env.seq)
      if (env.type === 'handshake_ack') {
        ack = env
        resolve({
          ws, clientId: String(env.clientId), get lastSeq() { return lastSeq }, frames, ack,
          call: (channel, ...a) => new Promise((res, rej) => {
            const id = crypto.randomUUID()
            pending.set(id, (e, b) => (e.error ? rej(new Error(JSON.stringify(e.error))) : res({ result: e.result, bytes: b })))
            ws.send(JSON.stringify({ id, type: 'request', channel, args: a }))
          }),
          close: () => ws.close(),
        } as Conn & { ack: Record<string, unknown> })
        return
      }
      if (env.type === 'response' && typeof env.id === 'string') pending.get(env.id)?.(env, bytes)
    }
    setTimeout(() => { if (!ack) reject(new Error('handshake timeout')) }, 15000)
  })
}

/** Rough per-category split of a Session payload (JSON bytes). */
function split(session: { messages?: Array<Record<string, unknown>> }) {
  const cat = { userText: 0, assistantText: 0, toolInput: 0, toolResult: 0, thumbnailBase64: 0, resizedBase64: 0, otherMsg: 0 }
  let count = 0
  for (const m of session.messages ?? []) {
    count++
    const total = JSON.stringify(m).length
    let known = 0
    const add = (k: keyof typeof cat, n: number) => { cat[k] += n; known += n }
    if ((m.role ?? m.type) === 'user') add('userText', String(m.content ?? '').length)
    if ((m.role ?? m.type) === 'assistant') add('assistantText', String(m.content ?? '').length)
    if (m.toolInput) add('toolInput', JSON.stringify(m.toolInput).length)
    if (m.toolResult) add('toolResult', String(m.toolResult).length)
    for (const a of (m.attachments as Array<Record<string, string>> | undefined) ?? []) {
      if (a.thumbnailBase64) add('thumbnailBase64', a.thumbnailBase64.length)
      if (a.resizedBase64) add('resizedBase64', a.resizedBase64.length)
    }
    cat.otherMsg += Math.max(0, total - known)
  }
  return { count, ...cat }
}

const rows: unknown[] = []
const conn = await connect()
console.log(`connected as ${conn.clientId}; server advertises ${((conn.ack.registeredChannels as string[]) ?? []).length} channels, maxMessageBytes=${conn.ack.maxMessageBytes}`)
if (PID) console.log(`server RSS before: ${procMem(PID).rssMB.toFixed(0)} MB`)

if (args.list) {
  const { result, bytes } = await conn.call('sessions:get')
  console.log(`sessions:get (list, no messages): ${(bytes / 1024).toFixed(0)} KB for ${(result as unknown[]).length} sessions`)
}

for (const id of SESSIONS) {
  const t0 = performance.now()
  const { result, bytes } = await conn.call('sessions:getMessages', id)
  const ms = performance.now() - t0
  const s = split(result as never)
  rows.push({ id, frameBytes: bytes, ms: Math.round(ms), ...s })
  console.log(`${id}: frame ${mb(bytes)} in ${ms.toFixed(0)} ms; ${s.count} messages; ` +
    `user ${mb(s.userText)}, assistant ${mb(s.assistantText)}, toolInput ${mb(s.toolInput)}, toolResult ${mb(s.toolResult)}, ` +
    `thumbs ${mb(s.thumbnailBase64)}, resized ${mb(s.resizedBase64)}, other(json overhead/meta) ${mb(s.otherMsg)}`)
  if (PID) console.log(`  server RSS after: ${procMem(PID).rssMB.toFixed(0)} MB`)
}

if (args.reconnect) {
  const clientId = conn.clientId
  const lastSeq = conn.lastSeq
  conn.close()
  await new Promise(r => setTimeout(r, 300))
  const re = await connect({ clientId, lastSeq })
  await new Promise(r => setTimeout(r, 500))
  const replayBytes = re.frames.reduce((n, f) => n + f.bytes, 0)
  console.log(`reconnect: reconnected=${re.ack.reconnected} stale=${re.ack.stale}; frames after handshake: ${re.frames.length}, ${mb(replayBytes)}`)
  re.close()
}
conn.close()
console.log(JSON.stringify(rows))
process.exit(0)
