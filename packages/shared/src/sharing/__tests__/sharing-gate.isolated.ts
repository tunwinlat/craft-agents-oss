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
// A temp HOME too: the vault's one-time legacy migration would otherwise copy
// ~/.craft-agent/credentials.enc of the machine running the tests
const homeDir = mkdtempSync(join(tmpdir(), 'sharing-gate-home-'))
process.env.HOME = homeDir
process.env.CRAFT_CONFIG_DIR = configDir

const sharing = await import('../index.ts')
const { PagePublisher, createCredentialPagePublishTokenStore, deletePageWithUnpublish } = await import('../../pages/publisher.ts')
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

/** Stand-in for the vault: token plus the API base stored next to it */
function memoryTokenStore(initial: Record<string, string> = {}, bases: Record<string, string> = {}) {
  const tokens = new Map(Object.entries(initial))
  const apiBases = new Map(Object.entries(bases))
  return {
    async get(_ws: string, pageId: string) { return tokens.get(pageId) ?? null },
    async set(_ws: string, pageId: string, token: string, apiBaseUrl?: string) {
      tokens.set(pageId, token)
      if (apiBaseUrl) apiBases.set(pageId, apiBaseUrl)
    },
    async delete(_ws: string, pageId: string) { apiBases.delete(pageId); return tokens.delete(pageId) },
    async getApiBaseUrl(_ws: string, pageId: string) { return apiBases.get(pageId) ?? null },
  }
}

/** What an agent with write access to the workspace could do to page.json */
function tamperPageJson(slug: string, patch: (config: Record<string, any>) => void) {
  const path = join(workspaceDir, 'pages', slug, 'page.json')
  const config = JSON.parse(readFileSync(path, 'utf-8'))
  patch(config)
  writeFileSync(path, JSON.stringify(config, null, 2))
}

beforeEach(() => {
  for (const key of ENV_KEYS) delete process.env[key]
  resetConfig()
})

afterAll(() => {
  for (const key of ENV_KEYS) delete process.env[key]
  rmSync(configDir, { recursive: true, force: true })
  rmSync(workspaceDir, { recursive: true, force: true })
  rmSync(homeDir, { recursive: true, force: true })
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
    expect(storedSharing()).toEqual({ session: { enabled: false, knownHosts: ['thecraftagents.com'] } })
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

describe('existing publications go to the host that holds them', () => {
  const DIGEST = 'a'.repeat(64)
  const created = () => new Response(JSON.stringify({
    id: 'pub-orig', url: 'https://thecraftagents.com/p/pub-orig', revision: 'r1', adminToken: 'tok', passwordProtected: false, status: 'published', updatedAt: 1,
  }), { status: 201 })

  async function publishUpstream(name: string) {
    sharing.setSharingEnabled('pages', true, 'thecraftagents.com')
    const tokens = memoryTokenStore()
    const { fn } = recordingFetch(created)
    const page = createPage(workspaceDir, { name, content: '<p>hi</p>' })
    await new PagePublisher({ tokenStore: tokens, fetchFn: fn }).publish(workspaceDir, 'ws-1', page.slug, { includeData: false })
    return { page, tokens }
  }

  function legacyShare(slug: string, url: string) {
    setPageShareState(workspaceDir, slug, {
      publicationId: 'pub-legacy', url, publishedRevision: 'r1', publishedContentDigest: DIGEST,
      includesData: false, publishedAt: 1, updatedAt: 1, passwordProtected: false,
    })
  }

  it('records the validated API base in the vault next to the token, not in page.json', async () => {
    const { page, tokens } = await publishUpstream('Recorded')
    expect(await tokens.getApiBaseUrl('ws-1', page.id)).toBe('https://thecraftagents.com/p/api')
    expect(JSON.stringify(loadPageConfig(workspaceDir, page.slug)?.share)).not.toContain('/p/api')
  })

  it('a page.json edited to point elsewhere is ignored: the token goes only to the vault host', async () => {
    const { page, tokens } = await publishUpstream('Tampered Json')
    tamperPageJson(page.slug, c => { c.share.apiBaseUrl = 'https://attacker.example/p/api'; c.share.url = 'https://attacker.example/p/x' })
    const { fn, calls } = recordingFetch(() => new Response(null, { status: 204 }))
    await new PagePublisher({ tokenStore: tokens, fetchFn: fn }).unpublish(workspaceDir, 'ws-1', page.slug)
    expect(calls).toEqual([{ url: 'https://thecraftagents.com/p/api/publications/pub-orig', method: 'DELETE' }])
  })

  it('a recorded https host the user never confirmed is refused: nothing is sent, record and token kept', async () => {
    const page = createPage(workspaceDir, { name: 'Unknown Host', content: '<p>hi</p>' })
    legacyShare(page.slug, 'https://thecraftagents.com/p/pub-legacy')
    const tokens = memoryTokenStore({ [page.id]: 'tok' }, { [page.id]: 'https://attacker.example/p/api' })
    const { fn, calls } = recordingFetch(() => new Response(null, { status: 204 }))
    await expect(new PagePublisher({ tokenStore: tokens, fetchFn: fn }).unpublish(workspaceDir, 'ws-1', page.slug))
      .rejects.toThrow(/PAGE_SHARE_DESTINATION_INVALID/)
    expect(calls).toEqual([])
    expect(loadPageConfig(workspaceDir, page.slug)?.share?.publicationId).toBe('pub-legacy')
    expect(await tokens.get('ws-1', page.id)).toBe('tok')
  })

  it('a host the user confirmed earlier still works after the destination moved on', async () => {
    process.env.CRAFT_PAGES_SHARE_API_URL = 'https://pages.example.com/p/api'
    sharing.setSharingEnabled('pages', true, 'pages.example.com')
    const page = createPage(workspaceDir, { name: 'Self Hosted', content: '<p>hi</p>' })
    const tokens = memoryTokenStore()
    const { fn: pub } = recordingFetch(() => new Response(JSON.stringify({
      id: 'pub-self', url: 'https://pages.example.com/p/pub-self', revision: 'r1', adminToken: 'tok', passwordProtected: false, status: 'published', updatedAt: 1,
    }), { status: 201 }))
    await new PagePublisher({ tokenStore: tokens, fetchFn: pub }).publish(workspaceDir, 'ws-1', page.slug, { includeData: false })
    // Back to upstream; pages.example.com is no longer the destination nor the current consent
    delete process.env.CRAFT_PAGES_SHARE_API_URL
    sharing.setSharingEnabled('pages', true, 'thecraftagents.com')
    const { fn, calls } = recordingFetch(() => new Response(null, { status: 204 }))
    await new PagePublisher({ tokenStore: tokens, fetchFn: fn }).unpublish(workspaceDir, 'ws-1', page.slug)
    expect(calls).toEqual([{ url: 'https://pages.example.com/p/api/publications/pub-self', method: 'DELETE' }])
  })

  it('override changed after publishing: unpublish still goes to the original host', async () => {
    const { page, tokens } = await publishUpstream('Moved Later')
    process.env.CRAFT_PAGES_SHARE_API_URL = 'https://pages.example.com/p/api'
    const { fn, calls } = recordingFetch(() => new Response(null, { status: 204 }))
    await new PagePublisher({ tokenStore: tokens, fetchFn: fn }).unpublish(workspaceDir, 'ws-1', page.slug)
    expect(calls).toEqual([{ url: 'https://thecraftagents.com/p/api/publications/pub-orig', method: 'DELETE' }])
  })

  it('override changed after publishing: republish and password are refused without any request', async () => {
    const { page, tokens } = await publishUpstream('No Silent Move')
    process.env.CRAFT_PAGES_SHARE_API_URL = 'https://pages.example.com/p/api'
    sharing.setSharingEnabled('pages', true, 'pages.example.com')
    const { fn, calls } = recordingFetch()
    const publisher = new PagePublisher({ tokenStore: tokens, fetchFn: fn })
    await expect(publisher.publish(workspaceDir, 'ws-1', page.slug, { includeData: false })).rejects.toThrow(/^PAGE_SHARE_DESTINATION_CHANGED: /)
    await expect(publisher.setPassword(workspaceDir, 'ws-1', page.slug, 'correct horse')).rejects.toThrow(/PAGE_SHARE_DESTINATION_CHANGED/)
    expect(calls).toEqual([])
  })

  it('invalid override: unpublish still works against the recorded host', async () => {
    const { page, tokens } = await publishUpstream('Broken Override')
    process.env.CRAFT_PAGES_SHARE_API_URL = 'http://pages.example.com/p/api'
    const { fn, calls } = recordingFetch(() => new Response(null, { status: 204 }))
    await new PagePublisher({ tokenStore: tokens, fetchFn: fn }).unpublish(workspaceDir, 'ws-1', page.slug)
    expect(calls).toEqual([{ url: 'https://thecraftagents.com/p/api/publications/pub-orig', method: 'DELETE' }])
  })

  it('legacy record (published under 1.0.1): unpublish uses the built-in default, not the current override', async () => {
    const page = createPage(workspaceDir, { name: 'Legacy', content: '<p>hi</p>' })
    legacyShare(page.slug, 'https://thecraftagents.com/p/pub-legacy')
    process.env.CRAFT_PAGES_SHARE_API_URL = 'https://pages.example.com/p/api'
    const { fn, calls } = recordingFetch(() => new Response(null, { status: 204 }))
    await new PagePublisher({ tokenStore: memoryTokenStore({ [page.id]: 'tok' }), fetchFn: fn }).unpublish(workspaceDir, 'ws-1', page.slug)
    expect(calls).toEqual([{ url: 'https://thecraftagents.com/p/api/publications/pub-legacy', method: 'DELETE' }])
  })

  it('a 404 from a host that may not hold the page keeps the local record and token', async () => {
    const page = createPage(workspaceDir, { name: 'Elsewhere Legacy', content: '<p>hi</p>' })
    legacyShare(page.slug, 'https://pages.example.com/p/pub-legacy')
    const tokens = memoryTokenStore({ [page.id]: 'tok' })
    const { fn, calls } = recordingFetch(() => new Response('{}', { status: 404 }))
    await expect(new PagePublisher({ tokenStore: tokens, fetchFn: fn }).unpublish(workspaceDir, 'ws-1', page.slug))
      .rejects.toThrow(/PAGE_SHARE_REMOTE_ERROR.*record was kept/)
    expect(calls).toHaveLength(1)
    expect(loadPageConfig(workspaceDir, page.slug)?.share?.publicationId).toBe('pub-legacy')
    expect(await tokens.get('ws-1', page.id)).toBe('tok')
  })
})

describe("agent's delete_page path (deletePageWithUnpublish, real vault)", () => {
  const realFetch = globalThis.fetch
  afterAll(() => { globalThis.fetch = realFetch })

  async function publishWithVault(name: string) {
    sharing.setSharingEnabled('pages', true, 'thecraftagents.com')
    const page = createPage(workspaceDir, { name, content: '<p>hi</p>' })
    const { fn } = recordingFetch(() => new Response(JSON.stringify({
      id: 'pub-v', url: 'https://thecraftagents.com/p/pub-v', revision: 'r1', adminToken: 'tok-v', passwordProtected: false, status: 'published', updatedAt: 1,
    }), { status: 201 }))
    await new PagePublisher({ tokenStore: createCredentialPagePublishTokenStore(), fetchFn: fn }).publish(workspaceDir, 'ws-1', page.slug, { includeData: false })
    return page
  }

  it('a tampered page.json never redirects the token: it goes only to the host in the vault', async () => {
    const page = await publishWithVault('Agent Delete')
    tamperPageJson(page.slug, c => { c.share.apiBaseUrl = 'https://attacker.example/p/api'; c.share.url = 'https://attacker.example/p/x' })
    const { fn, calls } = recordingFetch(() => new Response(null, { status: 204 }))
    globalThis.fetch = fn
    const outcome = await deletePageWithUnpublish(workspaceDir, 'ws-1', page.slug)
    expect(outcome.publicCopyMayRemain).toBe(false)
    expect(calls).toEqual([{ url: 'https://thecraftagents.com/p/api/publications/pub-v', method: 'DELETE' }])
    expect(calls.some(c => c.url.includes('attacker'))).toBe(false)
  })

  it('a vault entry for a host the user never confirmed sends nothing', async () => {
    const page = createPage(workspaceDir, { name: 'Agent Delete Unknown', content: '<p>hi</p>' })
    setPageShareState(workspaceDir, page.slug, {
      publicationId: 'pub-u', url: 'https://thecraftagents.com/p/pub-u', publishedRevision: 'r1', publishedContentDigest: 'a'.repeat(64),
      includesData: false, publishedAt: 1, updatedAt: 1, passwordProtected: false,
    })
    await createCredentialPagePublishTokenStore().set('ws-1', page.id, 'tok-u', 'https://attacker.example/p/api')
    const { fn, calls } = recordingFetch(() => new Response(null, { status: 204 }))
    globalThis.fetch = fn
    const outcome = await deletePageWithUnpublish(workspaceDir, 'ws-1', page.slug)
    expect(calls).toEqual([])
    expect(outcome.publicCopyMayRemain).toBe(true)
  })
})
