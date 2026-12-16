/**
 * Web UI session cookies are signed with a key distinct from the RPC bearer token, so the signing
 * key never doubles as a credential and a cookie signed with the token itself is worthless.
 */
import { describe, expect, it } from 'bun:test'
import { hkdfSync } from 'node:crypto'
import { createSessionToken, deriveWebuiSessionSecret, validateSession } from '../auth'

const hkdfHex = (token: string, info: string) =>
  Buffer.from(hkdfSync('sha256', token, '', info, 32)).toString('hex')

const TOKEN = 'a3f1c9e07b2d4e8f9a6b5c4d3e2f1a0b9c8d7e6f5a4b3c2d1e0f9a8b7c6d5e4f'

describe('deriveWebuiSessionSecret', () => {
  it('derives a stable secret that is not the token', () => {
    const secret = deriveWebuiSessionSecret(TOKEN)
    expect(secret).toMatch(/^[0-9a-f]{64}$/)
    expect(secret).not.toBe(TOKEN)
    expect(secret).not.toContain(TOKEN)
    // Stable across restarts while the token is unchanged, so sessions survive them.
    expect(deriveWebuiSessionSecret(TOKEN)).toBe(secret)
    // Rotating the token invalidates every existing session.
    expect(deriveWebuiSessionSecret(`${TOKEN}0`)).not.toBe(secret)
  })

  it('uses an explicitly configured secret as is', () => {
    expect(deriveWebuiSessionSecret(TOKEN, 'explicit-session-secret')).toBe('explicit-session-secret')
  })

  it('rejects a cookie signed with the raw server token', async () => {
    const secret = deriveWebuiSessionSecret(TOKEN)
    const forged = await createSessionToken(TOKEN)
    const genuine = await createSessionToken(secret)

    expect(await validateSession(`craft_session=${forged}`, secret)).toBeNull()
    expect(await validateSession(`craft_session=${genuine}`, secret)).not.toBeNull()
  })

  it('pins the HKDF label to muskeg-hub/webui-session-jwt/v1', () => {
    expect(deriveWebuiSessionSecret(TOKEN)).toBe(hkdfHex(TOKEN, 'muskeg-hub/webui-session-jwt/v1'))
  })

  it('rejects a cookie signed under the pre-rename HKDF label (existing sessions end once)', async () => {
    const oldSecret = hkdfHex(TOKEN, 'craft-agent/webui-session-jwt/v1')
    const secret = deriveWebuiSessionSecret(TOKEN)
    expect(oldSecret).not.toBe(secret)

    const stale = await createSessionToken(oldSecret)

    expect(await validateSession(`craft_session=${stale}`, oldSecret)).not.toBeNull()
    expect(await validateSession(`craft_session=${stale}`, secret)).toBeNull()
  })
})
