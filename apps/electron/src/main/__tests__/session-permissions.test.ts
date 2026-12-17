import { describe, it, expect } from 'bun:test'
import { installAppSessionPermissions, isAppPermissionAllowed } from '../session-permissions'

describe('isAppPermissionAllowed', () => {
  it('denies clipboard read-back', () => {
    expect(isAppPermissionAllowed('clipboard-read')).toBe(false)
    expect(isAppPermissionAllowed('clipboard-read-write')).toBe(false)
    expect(isAppPermissionAllowed('deprecated-sync-clipboard-read')).toBe(false)
  })

  it('still allows what the renderer uses', () => {
    expect(isAppPermissionAllowed('clipboard-sanitized-write')).toBe(true)
    expect(isAppPermissionAllowed('fullscreen')).toBe(true)
  })

  it('denies everything else by default', () => {
    for (const p of ['media', 'geolocation', 'notifications', 'midi', 'openExternal', 'display-capture', 'unknown-future-permission', '']) {
      expect(isAppPermissionAllowed(p)).toBe(false)
    }
  })
})

describe('installAppSessionPermissions', () => {
  function install() {
    let check: ((wc: unknown, permission: string, origin: string) => boolean) | undefined
    let request: ((wc: unknown, permission: string, cb: (allow: boolean) => void, details: unknown) => void) | undefined
    const logged: string[] = []
    installAppSessionPermissions(
      {
        setPermissionCheckHandler: ((h: typeof check) => { check = h }) as never,
        setPermissionRequestHandler: ((h: typeof request) => { request = h }) as never,
      },
      (kind, permission) => logged.push(`${kind}:${permission}`),
    )
    return { check: check!, request: request!, logged }
  }

  it('installs both handlers and applies the policy to each', () => {
    const { check, request, logged } = install()
    expect(check(null, 'clipboard-read', 'file://')).toBe(false)
    expect(check(null, 'clipboard-sanitized-write', 'file://')).toBe(true)

    const results: Record<string, boolean> = {}
    for (const p of ['clipboard-read', 'clipboard-sanitized-write', 'media']) {
      request(null, p, (allow) => { results[p] = allow }, { requestingUrl: 'file:///app/index.html' })
    }
    expect(results).toEqual({ 'clipboard-read': false, 'clipboard-sanitized-write': true, media: false })
    expect(logged).toEqual(['check:clipboard-read', 'request:clipboard-read', 'request:media'])
  })
})
