/**
 * Request body cap for the Web UI HTTP endpoints (#16 follow-up, security finding N2).
 *
 * Oversized bodies get 413 without being buffered: a declared Content-Length over the cap is
 * refused before reading, and a chunked body is abandoned once its byte count passes the cap.
 * Covered on both server paths (Node adapter used in production, standalone Bun server) and on
 * the handler itself; a 413 never consumes login rate-limit budget.
 */

import { afterEach, describe, expect, it } from 'bun:test'
import { createServer as createNodeServer, type Server as NodeServer } from 'node:http'
import { connect } from 'node:net'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createWebuiHandler, startWebuiHttpServer, type WebuiHandler } from '../http-server'
import { nodeHttpAdapter } from '../node-adapter'
import { BodyTooLargeError, WEBUI_MAX_BODY_BYTES, declaredLengthExceeds, readBodyTextWithLimit } from '../body-limit'

const PASSWORD = 'test-password'
const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any
const cleanups: Array<() => void | Promise<void>> = []

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try { await fn() } catch { /* best-effort */ }
  }
})

function webuiDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'craft-webui-bodylimit-'))
  writeFileSync(join(dir, 'login.html'), 'login')
  writeFileSync(join(dir, 'index.html'), 'app')
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const handlerOptions = () => ({
  webuiDir: webuiDir(),
  secret: 'test-secret',
  password: PASSWORD,
  wsProtocol: 'ws' as const,
  wsPort: 9100,
  getHealthCheck: () => ({ status: 'ok' }),
  logger,
})

function makeHandler(): WebuiHandler {
  const handler = createWebuiHandler(handlerOptions())
  cleanups.push(() => handler.dispose())
  return handler
}

/** A JSON login body of exactly `size` bytes. */
function loginBodyOfSize(size: number, password = PASSWORD): string {
  const base = JSON.stringify({ password, pad: '' })
  return JSON.stringify({ password, pad: 'x'.repeat(size - base.length) })
}

// ---------------------------------------------------------------------------
// Raw HTTP client: full control over Content-Length, chunking and what is (not) sent.
// ---------------------------------------------------------------------------

interface RawResult { status: number | null; body: string }

/**
 * Send `head` and `parts`, keep the socket open (the body may be deliberately incomplete), and
 * resolve with the response once it has arrived (or the server closed the connection).
 */
function rawRequest(port: number, head: string, parts: Array<string | Buffer> = []): Promise<RawResult> {
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1')
    let data = ''
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      const match = data.match(/^HTTP\/1\.[01] (\d{3})/)
      const split = data.indexOf('\r\n\r\n')
      resolve({ status: match ? Number(match[1]) : null, body: split === -1 ? '' : data.slice(split + 4) })
    }
    const timer = setTimeout(finish, 3_000)
    socket.on('data', (chunk) => {
      data += chunk.toString('latin1')
      // Done once headers plus a Content-Length body (if any) have arrived.
      const split = data.indexOf('\r\n\r\n')
      if (split === -1) return
      const length = data.slice(0, split).match(/\r\ncontent-length:\s*(\d+)/i)
      if (length && data.length - split - 4 >= Number(length[1])) finish()
    })
    socket.on('close', finish)
    socket.on('error', finish)
    socket.on('connect', () => {
      socket.write(head)
      for (const part of parts) socket.write(part)
    })
  })
}

function postHead(path: string, headers: Record<string, string | number>): string {
  const lines = [`POST ${path} HTTP/1.1`, 'Host: 127.0.0.1', ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`)]
  return `${lines.join('\r\n')}\r\n\r\n`
}

function chunk(payload: string): string {
  return `${Buffer.byteLength(payload).toString(16)}\r\n${payload}\r\n`
}

async function sendLogin(port: number, body: string, headers: Record<string, string> = {}): Promise<RawResult> {
  return rawRequest(port, postHead('/api/auth', {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    Connection: 'close',
    ...headers,
  }), [body])
}

async function serverPaths(): Promise<Array<{ name: string; port: number }>> {
  const handler = makeHandler()
  const node: NodeServer = createNodeServer(nodeHttpAdapter(handler.fetch))
  await new Promise<void>(resolve => node.listen(0, '127.0.0.1', resolve))
  cleanups.push(() => new Promise<void>(resolve => node.close(() => resolve())))

  const bun = await startWebuiHttpServer({ port: 0, ...handlerOptions() })
  cleanups.push(() => bun.stop())

  return [
    { name: 'Node adapter', port: (node.address() as { port: number }).port },
    { name: 'Bun server', port: bun.port },
  ]
}

// ---------------------------------------------------------------------------

describe('body-limit helpers', () => {
  it('declaredLengthExceeds parses Content-Length strictly', () => {
    expect(declaredLengthExceeds('65537', 65536)).toBe(true)
    expect(declaredLengthExceeds(' 65536 ', 65536)).toBe(false)
    expect(declaredLengthExceeds(undefined, 10)).toBe(false)
    expect(declaredLengthExceeds('abc', 10)).toBe(false)
    expect(declaredLengthExceeds(['20', '5'], 10)).toBe(true)
  })

  it('readBodyTextWithLimit stops a stream as soon as it passes the limit', async () => {
    let pulls = 0
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++
        controller.enqueue(new Uint8Array(1024))
      },
    })
    const req = new Request('http://x/api/auth', { method: 'POST', body: stream, duplex: 'half' } as RequestInit)
    await expect(readBodyTextWithLimit(req, 4096)).rejects.toBeInstanceOf(BodyTooLargeError)
    // An endless stream: reading stopped right after the limit was crossed.
    expect(pulls).toBeLessThan(10)
  })

  it('readBodyTextWithLimit accepts a body of exactly the limit', async () => {
    const req = new Request('http://x/', { method: 'POST', body: 'a'.repeat(100) })
    expect(await readBodyTextWithLimit(req, 100)).toHaveLength(100)
  })
})

describe('POST /api/auth body cap (handler)', () => {
  it('returns 413 for a declared Content-Length over the cap without reading the body', async () => {
    const handler = makeHandler()
    // A body that never produces data or ends: reading it would hang, so a prompt 413 shows the
    // declared length alone decided. (Request construction itself may pull once; that's Bun.)
    const body = new ReadableStream<Uint8Array>({ pull() { /* never enqueue, never close */ } })
    const res = await handler.fetch(new Request('http://127.0.0.1:9100/api/auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': String(WEBUI_MAX_BODY_BYTES + 1) },
      body,
      duplex: 'half',
    } as RequestInit), { remoteAddress: '203.0.113.1' })
    expect(res.status).toBe(413)
  })

  it('returns 413 for a streamed body that passes the cap, and 413s use no budget', async () => {
    const handler = makeHandler()
    const peer = '203.0.113.2'
    for (let i = 0; i < 10; i++) {
      const res = await handler.fetch(new Request('http://127.0.0.1:9100/api/auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: new ReadableStream<Uint8Array>({ pull(controller) { controller.enqueue(new Uint8Array(8192).fill(32)) } }),
        duplex: 'half',
      } as RequestInit), { remoteAddress: peer })
      expect(res.status).toBe(413)
    }
    const statuses: number[] = []
    for (let i = 0; i < 6; i++) {
      const res = await handler.fetch(new Request('http://127.0.0.1:9100/api/auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: 'wrong' }),
      }), { remoteAddress: peer })
      statuses.push(res.status)
    }
    expect(statuses).toEqual([401, 401, 401, 401, 401, 429])
  })

  it('still answers 415 before looking at the size', async () => {
    const handler = makeHandler()
    const res = await handler.fetch(new Request('http://127.0.0.1:9100/api/auth', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: 'x'.repeat(WEBUI_MAX_BODY_BYTES + 1),
    }), { remoteAddress: '203.0.113.3' })
    expect(res.status).toBe(415)
  })

  it('accepts a body of exactly the cap', async () => {
    const handler = makeHandler()
    const res = await handler.fetch(new Request('http://127.0.0.1:9100/api/auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: loginBodyOfSize(WEBUI_MAX_BODY_BYTES),
    }), { remoteAddress: '203.0.113.4' })
    expect(res.status).toBe(200)
  })
})

describe('body cap on both server paths', () => {
  it('refuses an oversized Content-Length with 413 without waiting for the body', async () => {
    for (const { name, port } of await serverPaths()) {
      // Declare 10 MB but send only a few bytes and keep the socket open: a server that tried
      // to read the body would never answer.
      const res = await rawRequest(port, postHead('/api/auth', {
        'Content-Type': 'application/json',
        'Content-Length': 10 * 1024 * 1024,
      }), ['{"password":'])
      expect({ name, status: res.status }).toEqual({ name, status: 413 })
    }
  })

  it('refuses an oversized chunked body with 413 once it passes the cap', async () => {
    for (const { name, port } of await serverPaths()) {
      // 80 KiB in 8 KiB chunks, no terminating chunk: the server must stop on its own count.
      const parts = Array.from({ length: 10 }, () => chunk(' '.repeat(8192)))
      const res = await rawRequest(port, postHead('/api/auth', {
        'Content-Type': 'application/json',
        'Transfer-Encoding': 'chunked',
      }), parts)
      expect({ name, status: res.status }).toEqual({ name, status: 413 })
    }
  })

  it('caps bodies on routes other than /api/auth too', async () => {
    for (const { name, port } of await serverPaths()) {
      const res = await rawRequest(port, postHead('/api/auth/logout', {
        'Content-Type': 'application/json',
        'Content-Length': 10 * 1024 * 1024,
      }), ['x'])
      expect({ name, status: res.status }).toEqual({ name, status: 413 })
    }
  })

  it('accepts a login body just under and exactly at the cap', async () => {
    for (const { name, port } of await serverPaths()) {
      for (const size of [WEBUI_MAX_BODY_BYTES - 1, WEBUI_MAX_BODY_BYTES]) {
        const res = await sendLogin(port, loginBodyOfSize(size))
        expect({ name, size, status: res.status }).toEqual({ name, size, status: 200 })
      }
      // A chunked body under the cap works too.
      const body = loginBodyOfSize(WEBUI_MAX_BODY_BYTES - 10)
      const res = await rawRequest(port, postHead('/api/auth', {
        'Content-Type': 'application/json',
        'Transfer-Encoding': 'chunked',
        Connection: 'close',
      }), [chunk(body.slice(0, 30_000)), chunk(body.slice(30_000)), '0\r\n\r\n'])
      expect({ name, status: res.status }).toEqual({ name, status: 200 })
    }
  })

  it('does not consume login budget with 413s', async () => {
    for (const { name, port } of await serverPaths()) {
      for (let i = 0; i < 8; i++) {
        const res = await sendLogin(port, loginBodyOfSize(WEBUI_MAX_BODY_BYTES + 1, 'wrong'))
        expect({ name, status: res.status }).toEqual({ name, status: 413 })
      }
      const statuses: number[] = []
      for (let i = 0; i < 6; i++) statuses.push((await sendLogin(port, JSON.stringify({ password: 'wrong' }))).status ?? 0)
      expect({ name, statuses }).toEqual({ name, statuses: [401, 401, 401, 401, 401, 429] })
    }
  })

  it('keeps serving after refusing oversized bodies', async () => {
    for (const { name, port } of await serverPaths()) {
      await rawRequest(port, postHead('/api/auth', { 'Content-Type': 'application/json', 'Content-Length': 10_000_000 }), ['{'])
      const health = await fetch(`http://127.0.0.1:${port}/health`)
      expect({ name, status: health.status }).toEqual({ name, status: 200 })
    }
  })
})
