/**
 * RFC 7239 `Forwarded` header parsing, shared by the WebSocket Origin check (transport/origin.ts)
 * and the Web UI HTTP handler (Secure cookie / browser-facing WebSocket URL).
 */

/**
 * A parameter of the first Forwarded element that has it. Anchored at a parameter boundary, so
 * neither `myhost=` nor a quoted value such as `for="_host=evil"` is read as `host=`.
 */
export function getForwardedParam(forwarded: string | null, key: 'host' | 'proto'): string | null {
  if (!forwarded) return null
  const param = new RegExp(`^\\s*${key}\\s*=\\s*(?:"([^"]*)"|([^\\s"]*))\\s*$`, 'i')
  // Split on , and ; outside quoted strings.
  for (const part of forwarded.match(/(?:[^,;"]|"[^"]*")+/g) ?? []) {
    const match = part.match(param)
    if (match) return (match[1] ?? match[2])?.trim() || null
  }
  return null
}
