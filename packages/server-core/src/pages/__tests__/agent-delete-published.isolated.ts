/**
 * The agent's delete_page on a published page (#71): when unpublish fails or
 * is refused, nothing is deleted. The page and its vault token stay, so the
 * public copy can still be removed, and the agent is told it is still online.
 *
 * Isolated: CRAFT_CONFIG_DIR (and HOME, for the vault's legacy migration)
 * must point at temp dirs before config and credentials are first imported,
 * and the test swaps globalThis.fetch.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const configDir = mkdtempSync(join(tmpdir(), 'agent-delete-config-'))
const homeDir = mkdtempSync(join(tmpdir(), 'agent-delete-home-'))
process.env.HOME = homeDir
process.env.CRAFT_CONFIG_DIR = configDir

const { buildPagesToolCallbacks } = await import('../tool-callbacks.ts')
const { createPage, setPageShareState, loadPageConfig } = await import('@craft-agent/shared/pages')
const { createCredentialPagePublishTokenStore } = await import('@craft-agent/shared/pages')
const { setSharingEnabled } = await import('@craft-agent/shared/sharing')

const realFetch = globalThis.fetch
let workspace: string
let calls: Array<{ url: string; method: string }>

function publishedPage(name: string) {
  const page = createPage(workspace, { name, content: '<p>hi</p>' })
  setPageShareState(workspace, page.slug, {
    publicationId: 'pub-1', url: 'https://thecraftagents.com/p/pub-1', publishedRevision: 'r1',
    publishedContentDigest: 'a'.repeat(64), includesData: false, publishedAt: 1, updatedAt: 1, passwordProtected: false,
  })
  return page
}

function callbacks() {
  return buildPagesToolCallbacks({ workspaceId: 'ws-1', workspaceRootPath: workspace, onPagesMutated: () => {} })
}

beforeEach(() => {
  writeFileSync(join(configDir, 'config.json'), JSON.stringify({ workspaces: [] }))
  workspace = mkdtempSync(join(tmpdir(), 'agent-delete-ws-'))
  calls = []
})

afterEach(() => {
  globalThis.fetch = realFetch
  rmSync(workspace, { recursive: true, force: true })
})

afterAll(() => {
  rmSync(configDir, { recursive: true, force: true })
  rmSync(homeDir, { recursive: true, force: true })
})

describe("agent delete_page on a published page", () => {
  it('refused unpublish (host not approved): nothing sent, page and vault token kept, agent told it is still online', async () => {
    const page = publishedPage('Refused')
    const tokens = createCredentialPagePublishTokenStore()
    await tokens.set('ws-1', page.id, 'tok-1', 'https://attacker.example/p/api')
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), method: init?.method ?? 'GET' })
      return new Response(null, { status: 204 })
    }) as typeof fetch

    await expect(callbacks().deletePage(page.slug)).rejects.toThrow(/PAGE_PUBLIC_COPY_STILL_ONLINE: .*still online/)
    expect(calls).toEqual([])
    expect(existsSync(join(workspace, 'pages', page.slug))).toBe(true)
    expect(loadPageConfig(workspace, page.slug)?.share?.publicationId).toBe('pub-1')
    expect(await tokens.get('ws-1', page.id)).toBe('tok-1')
  })

  it('network failure during unpublish: page and vault token kept', async () => {
    const page = publishedPage('Offline')
    const tokens = createCredentialPagePublishTokenStore()
    await tokens.set('ws-1', page.id, 'tok-2', 'https://thecraftagents.com/p/api')
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), method: init?.method ?? 'GET' })
      throw new TypeError('fetch failed')
    }) as unknown as typeof fetch

    await expect(callbacks().deletePage(page.slug)).rejects.toThrow(/PAGE_PUBLIC_COPY_STILL_ONLINE/)
    expect(calls).toEqual([{ url: 'https://thecraftagents.com/p/api/publications/pub-1', method: 'DELETE' }])
    expect(existsSync(join(workspace, 'pages', page.slug))).toBe(true)
    expect(loadPageConfig(workspace, page.slug)?.share?.publicationId).toBe('pub-1')
    expect(await tokens.get('ws-1', page.id)).toBe('tok-2')
  })

  it('server error during unpublish: page kept', async () => {
    const page = publishedPage('Server Error')
    await createCredentialPagePublishTokenStore().set('ws-1', page.id, 'tok-3', 'https://thecraftagents.com/p/api')
    globalThis.fetch = (async () => new Response('boom', { status: 500 })) as unknown as typeof fetch
    await expect(callbacks().deletePage(page.slug)).rejects.toThrow(/PAGE_PUBLIC_COPY_STILL_ONLINE/)
    expect(existsSync(join(workspace, 'pages', page.slug))).toBe(true)
  })

  it('successful unpublish: the page is deleted', async () => {
    setSharingEnabled('pages', true, 'thecraftagents.com')
    const page = publishedPage('Gone')
    const tokens = createCredentialPagePublishTokenStore()
    await tokens.set('ws-1', page.id, 'tok-4', 'https://thecraftagents.com/p/api')
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), method: init?.method ?? 'GET' })
      return new Response(null, { status: 204 })
    }) as typeof fetch

    expect(await callbacks().deletePage(page.slug)).toEqual({ deleted: true, publicCopyMayRemain: false })
    expect(calls).toEqual([{ url: 'https://thecraftagents.com/p/api/publications/pub-1', method: 'DELETE' }])
    expect(existsSync(join(workspace, 'pages', page.slug))).toBe(false)
    expect(await tokens.get('ws-1', page.id)).toBeNull()
  })
})
