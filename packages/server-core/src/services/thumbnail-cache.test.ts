import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ThumbnailCache } from './thumbnail-cache'

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

function file(content = 'png') {
  const dir = mkdtempSync(join(tmpdir(), 'thumb-cache-'))
  dirs.push(dir)
  const path = join(dir, 'a.png')
  writeFileSync(path, content)
  return path
}

describe('ThumbnailCache', () => {
  it('produces once per (path, variant) while the file is unchanged', async () => {
    const cache = new ThumbnailCache()
    const path = file()
    let calls = 0
    const produce = async () => `v${++calls}`
    expect(await cache.get(path, 'p:64', produce)).toBe('v1')
    expect(await cache.get(path, 'p:64', produce)).toBe('v1')
    expect(await cache.get(path, 'p:128', produce)).toBe('v2')
    expect(calls).toBe(2)
  })

  it('regenerates when the file changes (mtime or size)', async () => {
    const cache = new ThumbnailCache()
    const path = file('one')
    let calls = 0
    const produce = async () => `v${++calls}`
    await cache.get(path, 'p', produce)
    writeFileSync(path, 'one-but-longer')
    expect(await cache.get(path, 'p', produce)).toBe('v2')
    utimesSync(path, new Date(2030, 0, 1), new Date(2030, 0, 1))
    expect(await cache.get(path, 'p', produce)).toBe('v3')
  })

  it('shares one decode between concurrent requests, and does not cache failures', async () => {
    const cache = new ThumbnailCache()
    const path = file()
    let calls = 0
    let release!: () => void
    const gate = new Promise<void>(r => { release = r })
    const slow = async () => { calls++; await gate; return 'ok' }
    const both = Promise.all([cache.get(path, 'p', slow), cache.get(path, 'p', slow)])
    release()
    expect(await both).toEqual(['ok', 'ok'])
    expect(calls).toBe(1)

    const other = file('other')
    await expect(cache.get(other, 'p', async () => { throw new Error('boom') })).rejects.toThrow('boom')
    expect(await cache.get(other, 'p', async () => 'fine')).toBe('fine')
  })

  it('evicts least recently used entries over the byte cap and skips oversized values', async () => {
    const cache = new ThumbnailCache(10)
    const a = file('a'), b = file('b'), c = file('c')
    await cache.get(a, 'p', async () => '1234')
    await cache.get(b, 'p', async () => '1234')
    await cache.get(a, 'p', async () => 'stale') // touch a: b is now least recent
    await cache.get(c, 'p', async () => '1234')  // 12 > 10: evicts b
    expect(cache.totalBytes).toBe(8)
    expect(await cache.get(a, 'p', async () => 'regen')).toBe('1234')
    expect(await cache.get(b, 'p', async () => 'regen')).toBe('regen')
    const big = file('big')
    await cache.get(big, 'p', async () => 'x'.repeat(11))
    expect(cache.size).toBeLessThanOrEqual(3)
  })

  it('falls through to produce() when the file cannot be stat-ed', async () => {
    const cache = new ThumbnailCache()
    await expect(cache.get('/nonexistent/x.png', 'p', async () => { throw new Error('ENOENT') })).rejects.toThrow('ENOENT')
    expect(cache.size).toBe(0)
  })
})
