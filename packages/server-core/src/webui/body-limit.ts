/**
 * Request body size limits for the Web UI HTTP endpoints.
 *
 * Every Web UI HTTP route takes either no body or a small JSON body (`POST /api/auth` sends
 * `{ password }`); file uploads and everything else go over the WebSocket RPC. So bodies are
 * capped well below anything that could exhaust memory, and the cap is enforced while reading:
 * a declared Content-Length over the limit is refused without reading, and a chunked body is
 * abandoned as soon as the running byte count passes it.
 */

/** Largest request body the Web UI HTTP endpoints accept (64 KiB). */
export const WEBUI_MAX_BODY_BYTES = 64 * 1024

/** Thrown by `readBodyTextWithLimit` when the body is larger than the limit. */
export class BodyTooLargeError extends Error {
  constructor(readonly limit: number) {
    super(`Request body exceeds ${limit} bytes`)
    this.name = 'BodyTooLargeError'
  }
}

/** True when a Content-Length header declares more than `limit` bytes. Absent/invalid → false. */
export function declaredLengthExceeds(contentLength: string | string[] | null | undefined, limit: number): boolean {
  const value = Array.isArray(contentLength) ? contentLength[0] : contentLength
  if (value == null) return false
  const trimmed = value.trim()
  if (!/^\d+$/.test(trimmed)) return false
  return Number(trimmed) > limit
}

/**
 * Read a web `Request` body as UTF-8 text, refusing more than `limit` bytes: checks Content-Length
 * first, then counts bytes while streaming and cancels the stream once the limit is passed.
 * Throws `BodyTooLargeError`.
 */
export async function readBodyTextWithLimit(req: Request, limit: number): Promise<string> {
  if (declaredLengthExceeds(req.headers.get('content-length'), limit)) {
    throw new BodyTooLargeError(limit)
  }
  if (!req.body) return ''

  const reader = req.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > limit) {
      // Stop reading; don't wait for the peer to acknowledge the cancel.
      reader.cancel().catch(() => {})
      throw new BodyTooLargeError(limit)
    }
    chunks.push(value)
  }

  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(bytes)
}
