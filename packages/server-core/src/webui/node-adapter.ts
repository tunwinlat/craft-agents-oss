/**
 * Node HTTP ↔ Web Standard adapter.
 *
 * Bridges Node.js `(IncomingMessage, ServerResponse)` callbacks to
 * the web-standard `(Request) => Response` handler used by the WebUI.
 * This lets us serve the WebUI from the same HTTPS server that the
 * WsRpcServer creates for WebSocket connections.
 */

import type { IncomingMessage, ServerResponse } from 'node:http'
import { WEBUI_MAX_BODY_BYTES, declaredLengthExceeds } from './body-limit'

type WebHandler = (req: Request, info?: { remoteAddress?: string | null }) => Promise<Response> | Response

export interface NodeHttpAdapterOptions {
  /**
   * Largest request body buffered for the handler. Larger bodies get 413 without being read in
   * full. Default: WEBUI_MAX_BODY_BYTES (64 KiB) — every Web UI HTTP route takes no body or a
   * small JSON one; uploads go over the WebSocket RPC.
   */
  maxBodyBytes?: number
}

/**
 * Wrap a web-standard fetch handler as a Node HTTP request listener.
 * WebSocket upgrade requests are NOT routed through this adapter —
 * the `ws` library intercepts them at the 'upgrade' event level.
 */
export function nodeHttpAdapter(
  handler: WebHandler,
  options: NodeHttpAdapterOptions = {},
): (req: IncomingMessage, res: ServerResponse) => void {
  const maxBodyBytes = options.maxBodyBytes ?? WEBUI_MAX_BODY_BYTES
  return (nodeReq, nodeRes) => {
    handleRequest(handler, nodeReq, nodeRes, maxBodyBytes).catch((err) => {
      // A client that went away mid-request leaves nothing to answer.
      if (nodeRes.destroyed || nodeRes.writableEnded) return
      console.error('[webui-adapter] Unhandled error:', err)
      if (!nodeRes.headersSent) {
        nodeRes.writeHead(500, { 'Content-Type': 'text/plain' })
      }
      nodeRes.end('Internal Server Error')
    })
  }
}

const BODY_TOO_LARGE = Symbol('body-too-large')

/**
 * Buffer the request body, giving up (and pausing the stream) as soon as it passes `limit` bytes.
 * Rejects if the request errors or closes before the body is complete.
 */
function readNodeBody(nodeReq: IncomingMessage, limit: number): Promise<Buffer | typeof BODY_TOO_LARGE> {
  if (declaredLengthExceeds(nodeReq.headers['content-length'], limit)) {
    return Promise.resolve(BODY_TOO_LARGE)
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    const cleanup = () => {
      nodeReq.off('data', onData)
      nodeReq.off('end', onEnd)
      nodeReq.off('error', onError)
      nodeReq.off('close', onClose)
    }
    const onData = (chunk: Buffer | string) => {
      const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
      total += buffer.length
      if (total > limit) {
        cleanup()
        nodeReq.pause()
        resolve(BODY_TOO_LARGE)
        return
      }
      chunks.push(buffer)
    }
    const onEnd = () => {
      cleanup()
      resolve(Buffer.concat(chunks))
    }
    const onError = (err: Error) => {
      cleanup()
      reject(err)
    }
    const onClose = () => {
      cleanup()
      reject(new Error('Request closed before its body was complete'))
    }
    nodeReq.on('data', onData)
    nodeReq.on('end', onEnd)
    nodeReq.on('error', onError)
    nodeReq.on('close', onClose)
  })
}

/** Answer 413 and close the connection, so the unread rest of the body is never consumed. */
function respondBodyTooLarge(nodeReq: IncomingMessage, nodeRes: ServerResponse, limit: number): void {
  nodeRes.writeHead(413, { 'Content-Type': 'application/json', Connection: 'close' })
  nodeRes.end(JSON.stringify({ error: `Request body too large (limit ${limit} bytes)` }), () => {
    // Response is flushed; drop the connection rather than drain a body we refused.
    nodeReq.socket?.destroy()
  })
}

async function handleRequest(
  handler: WebHandler,
  nodeReq: IncomingMessage,
  nodeRes: ServerResponse,
  maxBodyBytes: number,
): Promise<void> {
  // Build web-standard Request from Node IncomingMessage
  const encrypted = !!(nodeReq.socket as any).encrypted
  const protocol = encrypted ? 'https' : 'http'
  const host = nodeReq.headers.host ?? 'localhost'
  const url = `${protocol}://${host}${nodeReq.url ?? '/'}`

  const headers = new Headers()
  const raw = nodeReq.rawHeaders
  for (let i = 0; i < raw.length; i += 2) {
    headers.append(raw[i], raw[i + 1])
  }

  let body: Buffer | null = null
  if (nodeReq.method !== 'GET' && nodeReq.method !== 'HEAD') {
    const read = await readNodeBody(nodeReq, maxBodyBytes)
    if (read === BODY_TOO_LARGE) {
      respondBodyTooLarge(nodeReq, nodeRes, maxBodyBytes)
      return
    }
    body = read
  }

  const request = new Request(url, {
    method: nodeReq.method,
    headers,
    body,
  })

  // The peer address lets the handler key login rate limiting per client (see client-ip.ts).
  const response = await handler(request, { remoteAddress: nodeReq.socket?.remoteAddress ?? null })

  // Write web-standard Response back to Node ServerResponse.
  // Headers.forEach iterates each value separately, which correctly
  // handles multi-value headers like Set-Cookie.
  const resHeaders: Record<string, string | string[]> = {}
  response.headers.forEach((value, key) => {
    const existing = resHeaders[key]
    if (existing) {
      resHeaders[key] = Array.isArray(existing)
        ? [...existing, value]
        : [existing, value]
    } else {
      resHeaders[key] = value
    }
  })

  nodeRes.writeHead(response.status, resHeaders)

  if (response.body) {
    const buffer = Buffer.from(await response.arrayBuffer())
    nodeRes.end(buffer)
  } else {
    nodeRes.end()
  }
}
