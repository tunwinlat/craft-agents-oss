import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  clearFileLoaderCaches,
  fileDataUrlLoader,
  loadFilePreviewDataUrl,
  rethrowReportingPrivateLock,
  setPrivateLockedFileHandler,
} from '../file-loaders'

const locked = () => Object.assign(new Error('PRIVATE_LOCKED: This session is private.'), { code: 'PRIVATE_LOCKED' })

describe('file-loaders', () => {
  const g = globalThis as unknown as { window?: unknown }
  let calls: string[]
  let reported: number
  let failWith: Error | null

  beforeEach(() => {
    calls = []
    reported = 0
    failWith = null
    g.window = {
      electronAPI: {
        readFileDataUrl: async (path: string) => {
          calls.push(`full:${path}`)
          if (failWith) throw failWith
          return `data:full:${path}`
        },
        readFilePreviewDataUrl: async (path: string, size: number) => {
          calls.push(`preview:${size}:${path}`)
          if (failWith) throw failWith
          return `data:preview:${size}:${path}`
        },
      },
    }
    setPrivateLockedFileHandler(() => { reported++ })
    clearFileLoaderCaches()
  })
  afterEach(() => {
    setPrivateLockedFileHandler(null)
    delete g.window
  })

  it('caches full-size reads and keeps preview sizes apart', async () => {
    expect(await fileDataUrlLoader.load('/s/a.png')).toBe('data:full:/s/a.png')
    await fileDataUrlLoader.load('/s/a.png')
    expect(await loadFilePreviewDataUrl('/s/a.png', 64)).toBe('data:preview:64:/s/a.png')
    expect(await loadFilePreviewDataUrl('/s/a.png', 128)).toBe('data:preview:128:/s/a.png')
    await loadFilePreviewDataUrl('/s/a.png', 64)
    expect(calls).toEqual(['full:/s/a.png', 'preview:64:/s/a.png', 'preview:128:/s/a.png'])
  })

  it('handles preview paths that contain the key separator', async () => {
    expect(await loadFilePreviewDataUrl('C:\\s\\a:b.png', 64)).toBe('data:preview:64:C:\\s\\a:b.png')
  })

  it('reports PRIVATE_LOCKED from either loader and keeps the error for the caller', async () => {
    failWith = locked()
    await expect(fileDataUrlLoader.load('/s/a.png')).rejects.toThrow('PRIVATE_LOCKED')
    await expect(loadFilePreviewDataUrl('/s/b.png', 64)).rejects.toThrow('PRIVATE_LOCKED')
    expect(reported).toBe(2)
  })

  it('does not report other failures', async () => {
    failWith = new Error('Request timeout: file:readDataUrl (30000ms)')
    await expect(fileDataUrlLoader.load('/s/a.png')).rejects.toThrow('Request timeout')
    expect(reported).toBe(0)
  })

  it('clearFileLoaderCaches forces the next read to go to the server', async () => {
    await fileDataUrlLoader.load('/s/a.png')
    clearFileLoaderCaches()
    await fileDataUrlLoader.load('/s/a.png')
    expect(calls).toEqual(['full:/s/a.png', 'full:/s/a.png'])
  })

  it('rethrowReportingPrivateLock reports a lock refusal and rethrows every error', () => {
    const err = locked()
    expect(() => rethrowReportingPrivateLock(err)).toThrow(err)
    expect(reported).toBe(1)
    const other = new Error('ENOENT')
    expect(() => rethrowReportingPrivateLock(other)).toThrow(other)
    expect(reported).toBe(1)
    // message-only form (contextBridge drops .code)
    expect(() => rethrowReportingPrivateLock(new Error('PRIVATE_LOCKED: x'))).toThrow()
    expect(reported).toBe(2)
  })
})
