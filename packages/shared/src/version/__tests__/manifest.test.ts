import { afterEach, describe, expect, it } from 'bun:test'
import { getLatestVersion, getManifest } from '../manifest.ts'

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
  delete process.env.CRAFT_VERSIONS_URL
})

describe('version manifest feed', () => {
  it('makes no network request when no feed is configured', async () => {
    let calls = 0
    globalThis.fetch = (async () => { calls++; throw new Error('unexpected fetch') }) as unknown as typeof fetch
    expect(await getLatestVersion()).toBeNull()
    expect(await getManifest('1.0.0')).toBeNull()
    expect(calls).toBe(0)
  })

  it('uses CRAFT_VERSIONS_URL when set', async () => {
    const urls: string[] = []
    globalThis.fetch = (async (url: string) => {
      urls.push(String(url))
      return new Response(JSON.stringify({ version: '9.9.9' }))
    }) as unknown as typeof fetch
    process.env.CRAFT_VERSIONS_URL = 'https://updates.example.com/feed/'
    expect(await getLatestVersion()).toBe('9.9.9')
    expect(urls).toEqual(['https://updates.example.com/feed/latest'])
  })
})
