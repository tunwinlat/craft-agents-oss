/**
 * Sharing opt-in (#71) end to end against a real config.json in a temp
 * CRAFT_CONFIG_DIR: default off, consent per host, operator kill switch, the
 * destination override, and PagePublisher refusing uploads (no request made)
 * while unpublish keeps working.
 *
 * Isolated: CONFIG_DIR is fixed when config/storage.ts is first imported, so
 * the env must be set before any import that pulls it in.
 */
import { afterAll, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const configDir = mkdtempSync(join(tmpdir(), 'sharing-gate-config-'))
const workspaceDir = mkdtempSync(join(tmpdir(), 'sharing-gate-ws-'))
process.env.CRAFT_CONFIG_DIR = configDir

const sharing = await import('../index.ts')
const { PagePublisher } = await import('../../pages/publisher.ts')
const { createPage, setPageShareState, loadPageConfig } = await import('../../pages/storage.ts')

const ENV_KEYS = ['CRAFT_SESSION_SHARE_URL', 'CRAFT_PAGES_SHARE_API_URL', 'CRAFT_FEATURE_PAGES_SHARING'] as const

function resetConfig(extra: Record<string, unknown> = {}) {
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({ workspaces: [], ...extra }, null, 2))
}

function storedSharing(): unknown {
  return JSON.parse(readFileSync(join(configDir, 'config.json'), 'utf-8')).sharing
}

/** fetch stand-in that records every call */
function recordingFetch(response: () => Response = () => new Response('{}', { status: 200 })) {
  const calls: Array<{ url: string; method: string }> = []
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), method: init?.method ?? 'GET' })
    return response()
  }) as typeof fetch
  return { fn, calls }
}

function memoryTokenStore(initial: Record<string, string> = {}) {
  const tokens = new Map(Object.entries(initial))
  return {
    async get(_ws: string, pageId: string) { return tokens.get(pageId) ?? null },
    async set(_ws: string, pageId: string, token: string) { tokens.set(pageId, token) },
    async delete(_ws: string, pageId: string) { return tokens.delete(pageId) },
  }
}

beforeEach(() => {
  for (const key of ENV_KEYS) delete process.env[key]
  resetConfig()
})

afterAll(() => {
  for (const key of ENV_KEYS) delete process.env[key]
  rmSync(configDir, { recursive: true, force: true })
  rmSync(workspaceDir, { recursive: true, force: true })
})

describe('sharing status', () => {
  it('is off for both kinds with no stored setting (fresh install, or an upgrade from 1.0.1)', () => {
    const status = sharing.getSharingStatus()
    expect(status.session).toMatchObject({ enabled: false, available: true, reason: 'disabled', host: 'thecraftagents.com', isUpstream: true })
    expect(status.pages).toMatchObject({ enabled: false, available: true, reason: 'disabled', host: 'thecraftagents.com', isUpstream: true })
    expect(() => sharing.assertSharingAllowed('session')).toThrow(/^SHARING_DISABLED: /)
    expect(() => sharing.assertSharingAllowed('pages')).toThrow(/^SHARING_DISABLED: /)
  })

  it('CRAFT_FEATURE_PAGES_SHARING=1 does not bypass the user opt-in', () => {
    process.env.CRAFT_FEATURE_PAGES_SHARING = '1'
    expect(sharing.getSharingStatus().pages.enabled).toBe(false)
    expect(() => sharing.assertSharingAllowed('pages')).toThrow(/SHARING_DISABLED/)
  })

  it('turning a kind on needs the host the user was shown, and is stored per kind', () => {
    expect(() => sharing.setSharingEnabled('session', true)).toThrow(/SHARING_CONSENT_MISMATCH/)
    expect(() => sharing.setSharingEnabled('session', true, 'share.example.com')).toThrow(/SHARING_CONSENT_MISMATCH/)
    expect(storedSharing()).toBeUndefined()

    const status = sharing.setSharingEnabled('session', true, 'thecraftagents.com')
    expect(status.session.enabled).toBe(true)
    expect(status.pages.enabled).toBe(false)
    expect(storedSharing()).toMatchObject({ session: { enabled: true, consentedHost: 'thecraftagents.com' } })
    expect(() => sharing.assertSharingAllowed('session')).not.toThrow()

    sharing.setSharingEnabled('session', false)
    expect(storedSharing()).toEqual({ session: { enabled: false } })
    expect(() => sharing.assertSharingAllowed('session')).toThrow(/SHARING_DISABLED/)
  })

  it('a changed destination needs a new confirmation, and the override host is what gets checked', () => {
    sharing.setSharingEnabled('session', true, 'thecraftagents.com')
    process.env.CRAFT_SESSION_SHARE_URL = 'https://share.example.com/'
    expect(sharing.resolveSessionShareBaseUrl()).toBe('https://share.example.com')
    expect(sharing.getSharingStatus().session).toMatchObject({ enabled: false, reason: 'consent-required', host: 'share.example.com', isUpstream: false })
    expect(() => sharing.assertSharingAllowed('session')).toThrow(/^SHARING_CONSENT_REQUIRED: /)
    // The URL the caller is about to use is what counts, not just the configured one
    expect(() => sharing.assertSharingAllowed('session', 'https://thecraftagents.com')).not.toThrow()

    sharing.setSharingEnabled('session', true, 'share.example.com')
    expect(() => sharing.assertSharingAllowed('session')).not.toThrow()
  })

  it('a plain-http override makes the kind unavailable instead of falling back to upstream', () => {
    sharing.setSharingEnabled('pages', true, 'thecraftagents.com')
    process.env.CRAFT_PAGES_SHARE_API_URL = 'http://pages.example.com/p/api'
    expect(sharing.getSharingStatus().pages).toMatchObject({ enabled: false, available: false, reason: 'unavailable' })
    expect(() => sharing.assertSharingAllowed('pages')).toThrow(/^SHARING_UNAVAILABLE: /)
    expect(() => sharing.setSharingEnabled('pages', true, 'pages.example.com')).toThrow(/SHARING_UNAVAILABLE/)
  })

  it('the operator kill switch turns pages off even after the user opted in, and can never turn them on', () => {
    sharing.setSharingEnabled('pages', true, 'thecraftagents.com')
    process.env.CRAFT_FEATURE_PAGES_SHARING = '0'
    expect(sharing.getSharingStatus().pages).toMatchObject({ enabled: false, available: false })
    expect(() => sharing.setSharingEnabled('pages', true, 'thecraftagents.com')).toThrow(/SHARING_UNAVAILABLE/)
    // Turning off still works
    expect(sharing.setSharingEnabled('pages', false).pages.enabled).toBe(false)
  })
})

describe('PagePublisher (server-side refusal)', () => {
  it('refuses publish and password changes while Pages publishing is off, without any request', async () => {
    const { fn, calls } = recordingFetch()
    const publisher = new PagePublisher({ tokenStore: memoryTokenStore(), fetchFn: fn })
    const page = createPage(workspaceDir, { name: 'Report', content: '<p>hi</p>' })

    await expect(publisher.publish(workspaceDir, 'ws-1', page.slug, { includeData: false }))
      .rejects.toThrow(/^PAGE_SHARING_DISABLED: SHARING_DISABLED: /)
    await expect(publisher.setPassword(workspaceDir, 'ws-1', page.slug, 'correct horse'))
      .rejects.toThrow(/PAGE_SHARING_DISABLED/)
    expect(calls).toEqual([])
  })

  it('refuses when the API base it would use is not the confirmed host', async () => {
    sharing.setSharingEnabled('pages', true, 'thecraftagents.com')
    const { fn, calls } = recordingFetch()
    const publisher = new PagePublisher({ tokenStore: memoryTokenStore(), fetchFn: fn, apiBaseUrl: 'https://pages.example.com/p/api' })
    const page = createPage(workspaceDir, { name: 'Elsewhere', content: '<p>hi</p>' })
    await expect(publisher.publish(workspaceDir, 'ws-1', page.slug, { includeData: false }))
      .rejects.toThrow(/SHARING_CONSENT_REQUIRED/)
    expect(calls).toEqual([])
  })

  it('publishes once the user opted in for that host', async () => {
    sharing.setSharingEnabled('pages', true, 'thecraftagents.com')
    const { fn, calls } = recordingFetch(() => new Response(JSON.stringify({
      id: 'pub1', url: 'https://thecraftagents.com/p/pub1', revision: 'r1', adminToken: 'tok', passwordProtected: false, status: 'published', updatedAt: 1,
    }), { status: 201 }))
    const publisher = new PagePublisher({ tokenStore: memoryTokenStore(), fetchFn: fn })
    const page = createPage(workspaceDir, { name: 'Allowed', content: '<p>hi</p>' })
    const updated = await publisher.publish(workspaceDir, 'ws-1', page.slug, { includeData: false })
    expect(updated.share?.publicationId).toBe('pub1')
    expect(calls).toEqual([{ url: 'https://thecraftagents.com/p/api/publications', method: 'POST' }])
  })

  it('unpublish keeps working while sharing is off, so earlier links can be withdrawn', async () => {
    const page = createPage(workspaceDir, { name: 'Old Link', content: '<p>hi</p>' })
    setPageShareState(workspaceDir, page.slug, {
      publicationId: 'pub-old',
      url: 'https://thecraftagents.com/p/pub-old',
      publishedRevision: 'r1',
      publishedContentDigest: 'a'.repeat(64),
      includesData: false,
      publishedAt: 1,
      updatedAt: 1,
      passwordProtected: false,
    })
    const { fn, calls } = recordingFetch(() => new Response(null, { status: 204 }))
    const publisher = new PagePublisher({ tokenStore: memoryTokenStore({ [page.id]: 'tok' }), fetchFn: fn })

    expect(sharing.getSharingStatus().pages.enabled).toBe(false)
    const result = await publisher.unpublish(workspaceDir, 'ws-1', page.slug)
    expect(result.warning).toBeUndefined()
    expect(calls).toEqual([{ url: 'https://thecraftagents.com/p/api/publications/pub-old', method: 'DELETE' }])
    expect(loadPageConfig(workspaceDir, page.slug)?.share).toBeUndefined()
  })
})
