/**
 * The Web UI HTTP handler reads RFC 7239 `Forwarded` with the same anchored parser as the
 * WebSocket Origin check (transport/forwarded.ts), so a quoted value or a look-alike parameter
 * name cannot stand in for host= / proto=.
 */

import { describe, expect, it } from 'bun:test'
import { getForwardedParam } from '../../transport/forwarded'
import { resolveWebSocketUrl, shouldUseSecureCookies } from '../http-server'

function request(forwarded: string, host = 'craft.example'): Request {
  return new Request(`http://${host}/api/config`, { headers: { host, forwarded } })
}

describe('getForwardedParam', () => {
  it('reads host and proto at parameter boundaries, quoted or not, from the first element that has them', () => {
    expect(getForwardedParam('for=10.0.0.1;host=craft.example;proto=https', 'host')).toBe('craft.example')
    expect(getForwardedParam('for=10.0.0.1; Proto=HTTPS', 'proto')).toBe('HTTPS')
    expect(getForwardedParam('host="craft.example:8443", host=other.example', 'host')).toBe('craft.example:8443')
    expect(getForwardedParam('for=1.1.1.1, for=2.2.2.2;proto=https', 'proto')).toBe('https')
  })

  it('ignores look-alike parameters and quoted values', () => {
    expect(getForwardedParam('for="_host=evil.example"', 'host')).toBeNull()
    expect(getForwardedParam('myhost=evil.example', 'host')).toBeNull()
    expect(getForwardedParam('for="x;proto=https"', 'proto')).toBeNull()
    expect(getForwardedParam(null, 'host')).toBeNull()
    expect(getForwardedParam('host=', 'host')).toBeNull()
  })
})

describe('Web UI handler Forwarded parsing', () => {
  const ws = { wsProtocol: 'ws' as const, wsPort: 9100 }

  it('honours a real Forwarded host/proto', () => {
    const req = request('for=10.0.0.1;host=public.example;proto=https', '127.0.0.1:9100')
    expect(resolveWebSocketUrl(req, ws)).toBe('wss://public.example:9100')
    expect(shouldUseSecureCookies(req)).toBe(true)
  })

  it('does not take host or proto from a quoted or look-alike parameter', () => {
    const injected = request('for="_host=evil.example;proto=https";myproto=https')
    expect(resolveWebSocketUrl(injected, ws)).toBe('ws://craft.example:9100')
    expect(shouldUseSecureCookies(injected)).toBe(false)
  })
})
