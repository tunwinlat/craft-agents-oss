/**
 * Client identity for Web UI login rate limiting.
 *
 * The key is the socket peer address, unless that peer is a configured trusted proxy
 * (`CRAFT_WEBUI_TRUSTED_PROXIES`), in which case it is the right-most `X-Forwarded-For` entry that
 * is not itself a trusted proxy: the address the outermost trusted hop actually saw. Entries left
 * of that are client-supplied and ignored. `X-Real-IP` is never used (some proxies, e.g. Tailscale
 * Serve, pass a client-sent value through unchanged).
 */

import { BlockList, isIP } from 'node:net'

/** Rate-limit key used when the socket peer is unknown (no address passed to the handler). */
export const UNKNOWN_PEER_KEY = 'direct'

/**
 * Normalise an IP address: strip brackets, an IPv6 zone and an XFF-style `:port`, unwrap
 * IPv4-mapped IPv6 (`::ffff:127.0.0.1` → `127.0.0.1`) and canonicalise IPv6.
 * Returns null when the value is not an IP address.
 */
export function normalizeIp(value: string | null | undefined): string | null {
  if (!value) return null
  let ip = value.trim()
  if (!ip) return null

  const bracketed = ip.match(/^\[([^\]]+)\](?::\d+)?$/)
  if (bracketed) ip = bracketed[1]!
  else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(ip)) ip = ip.slice(0, ip.lastIndexOf(':'))

  const zone = ip.indexOf('%')
  if (zone !== -1) ip = ip.slice(0, zone)

  const mapped = ip.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i)
  if (mapped) ip = mapped[1]!

  const family = isIP(ip)
  if (family === 4) return ip
  if (family === 6) {
    try {
      const canonical = new URL(`http://[${ip}]`).hostname.slice(1, -1)
      const remapped = canonical.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/)
      if (remapped) {
        const hi = parseInt(remapped[1]!, 16)
        const lo = parseInt(remapped[2]!, 16)
        return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`
      }
      return canonical
    } catch {
      return ip.toLowerCase()
    }
  }
  return null
}

export interface TrustedProxyMatcher {
  /** Normalised entries as configured (addresses and CIDR blocks). */
  readonly entries: readonly string[]
  /** Whether a (normalised) address is a trusted proxy. */
  has(ip: string): boolean
}

/**
 * Parse trusted proxy entries: IPv4/IPv6 addresses (IPv4-mapped IPv6 is unwrapped) or CIDR blocks
 * (`10.0.0.0/8`, `fd7a:115c:a1e0::/48`). Accepts an array or a comma-separated string.
 * Throws on an entry that is neither, so a typo fails loudly at startup.
 */
export function parseTrustedProxies(value: string | readonly string[] | null | undefined): TrustedProxyMatcher {
  const raw = value == null ? [] : typeof value === 'string' ? value.split(',') : value
  const blockList = new BlockList()
  const entries: string[] = []

  for (const item of raw) {
    const entry = item.trim()
    if (!entry) continue

    const slash = entry.indexOf('/')
    if (slash !== -1) {
      const base = normalizeIp(entry.slice(0, slash))
      const prefixText = entry.slice(slash + 1)
      const prefix = /^\d{1,3}$/.test(prefixText) ? Number(prefixText) : NaN
      const family = base ? isIP(base) : 0
      const maxPrefix = family === 4 ? 32 : 128
      if (!base || !family || !Number.isInteger(prefix) || prefix < 0 || prefix > maxPrefix) {
        throw new Error(`"${entry}" is not an IP address or CIDR block`)
      }
      blockList.addSubnet(base, prefix, family === 4 ? 'ipv4' : 'ipv6')
      entries.push(`${base}/${prefix}`)
      continue
    }

    const ip = normalizeIp(entry)
    if (!ip) throw new Error(`"${entry}" is not an IP address or CIDR block`)
    blockList.addAddress(ip, isIP(ip) === 4 ? 'ipv4' : 'ipv6')
    entries.push(ip)
  }

  return {
    entries,
    has: (ip: string) => {
      if (entries.length === 0) return false
      const family = isIP(ip)
      if (!family) return false
      return blockList.check(ip, family === 4 ? 'ipv4' : 'ipv6')
    },
  }
}

/**
 * The rate-limit key for a request.
 *
 * @param peerAddress  the socket's remote address (`socket.remoteAddress`, `server.requestIP()`)
 * @param forwardedFor the X-Forwarded-For header (all values, comma-joined)
 */
export function resolveClientKey(
  peerAddress: string | null | undefined,
  forwardedFor: string | null | undefined,
  trustedProxies: TrustedProxyMatcher,
): string {
  const peer = normalizeIp(peerAddress)
  // Without the peer we cannot tell whether forwarded headers came from a trusted proxy.
  if (!peer) return UNKNOWN_PEER_KEY
  if (!trustedProxies.has(peer) || !forwardedFor) return peer

  // Walk right to left past our own proxies; the first other address is the client.
  let lastTrusted = peer
  const hops = forwardedFor.split(',')
  for (let i = hops.length - 1; i >= 0; i--) {
    // Empty entries (`a, , b` or a trailing comma) carry no hop.
    if (!hops[i]!.trim()) continue
    const hop = normalizeIp(hops[i])
    // Malformed: nothing to its left can be trusted either.
    if (!hop) return lastTrusted
    if (!trustedProxies.has(hop)) return hop
    lastTrusted = hop
  }
  // Every hop is a trusted proxy: the client is one of our own hosts.
  return lastTrusted
}

/** Shortest prefixes that are not reported as suspiciously broad by `broadTrustedProxyEntries`. */
const MIN_REASONABLE_PREFIX = { 4: 8, 6: 32 } as const

/**
 * Trusted-proxy CIDR entries so broad (IPv4 shorter than /8, IPv6 shorter than /32, including /0)
 * that almost any client counts as a proxy and can choose its own rate-limit key via
 * X-Forwarded-For. Worth a startup warning; the global failure cap still applies.
 */
export function broadTrustedProxyEntries(entries: readonly string[]): string[] {
  return entries.filter((entry) => {
    const slash = entry.indexOf('/')
    if (slash === -1) return false
    const family = isIP(entry.slice(0, slash))
    if (family !== 4 && family !== 6) return false
    return Number(entry.slice(slash + 1)) < MIN_REASONABLE_PREFIX[family]
  })
}
