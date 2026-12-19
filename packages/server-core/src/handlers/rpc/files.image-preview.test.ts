/**
 * file:readImagePreview through the real handler: path guards, clamp, errors and caching.
 * (Config-secret refusal is covered with the other read channels in
 * handlers/__tests__/validate-file-path-config-secrets.test.ts; the Private lock in private-guards.test.ts.)
 */
import { afterAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { RPC_CHANNELS, type ImagePreviewResult } from '@craft-agent/shared/protocol'
import type { HandlerFn, RpcServer } from '../../transport/types'
import type { HandlerDeps } from '../handler-deps'
import { createHeadlessPlatform } from '../../runtime/platform-headless'
import { registerFilesHandlers, HANDLED_CHANNELS } from './files'

const dir = mkdtempSync(join(tmpdir(), 'image-preview-rpc-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const real = createHeadlessPlatform().imageProcessor
let metadataCalls = 0
const loggedWarnings: unknown[][] = []
const processCalls: Array<{ resize?: { width: number; height: number }; format?: string }> = []
const handlers = new Map<string, HandlerFn>()
const server: RpcServer = {
  handle(channel, handler) { handlers.set(channel, handler) },
  push() {},
  async invokeClient() { return undefined },
  hasClientCapability() { return false },
  findClientsWithCapability() { return [] },
}
const deps = {
  platform: {
    logger: { debug() {}, info() {}, warn: (...a: unknown[]) => { loggedWarnings.push(a) }, error() {} },
    imageProcessor: {
      getMetadata: (b: Buffer) => { metadataCalls++; return real.getMetadata(b) },
      process: (input: Buffer | string, opts?: Parameters<typeof real.process>[1]) => { processCalls.push({ resize: opts?.resize, format: opts?.format }); return real.process(input, opts) },
    },
  },
  sessionManager: { async waitForSessionsLoaded() {}, async waitForInit() {}, getSessions: () => [] },
} as unknown as HandlerDeps
registerFilesHandlers(server, deps)

const ctx = { clientId: 'renderer', workspaceId: undefined, webContentsId: undefined } as never
const call = (...args: unknown[]) => handlers.get(RPC_CHANNELS.file.READ_IMAGE_PREVIEW)!(ctx, ...args) as Promise<ImagePreviewResult>

async function png(name: string, width: number, height: number): Promise<string> {
  const path = join(dir, name)
  const raw = Buffer.alloc(width * height * 3)
  for (let i = 0; i < raw.length; i++) raw[i] = (i * 7919 + (i >> 5)) & 0xff
  writeFileSync(path, await sharp(raw, { raw: { width, height, channels: 3 } }).png().toBuffer())
  return path
}

describe('file:readImagePreview handler', () => {
  it('is registered as a handled channel', () => {
    expect(HANDLED_CHANNELS).toContain(RPC_CHANNELS.file.READ_IMAGE_PREVIEW)
    expect(handlers.has(RPC_CHANNELS.file.READ_IMAGE_PREVIEW)).toBe(true)
  })

  it('defaults to 720 px and reports source dimensions', async () => {
    const path = await png('default.png', 1500, 1000)
    const result = await call(path)
    expect(Math.max(result.width, result.height)).toBe(720)
    expect([result.sourceWidth, result.sourceHeight]).toEqual([1500, 1000])
    expect(result.dataUrl.startsWith(`data:${result.mime};base64,`)).toBe(true)
  })

  it('honours the clamp: a tiny request becomes 64 px, a huge one 1280 px, junk the default', async () => {
    const path = await png('clamp.png', 2000, 2000)
    expect((await call(path, 1)).width).toBe(64)
    expect((await call(path, 10_000_000)).width).toBe(1280)
    expect((await call(path, 'big')).width).toBe(720)
    expect((await call(path, NaN)).width).toBe(720)
    expect((await call(path, 200)).width).toBe(256) // snapped up to the next step
  })

  it('serves a repeat request from the cache without decoding again', async () => {
    const path = await png('cache.png', 1400, 1400)
    const first = await call(path, 500)
    const before = processCalls.length
    expect(await call(path, 500)).toEqual(first)
    expect(processCalls.length).toBe(before)
    await call(path, 501) // snaps to the same 720 step as 500: still one cache entry
    expect(processCalls.length).toBe(before)
    await call(path, 100) // a different step is another entry
    expect(processCalls.length).toBe(before + 1)
  })

  it('refuses an over-cap image (16000x16000) in well under a second, before any decode, with an IMAGE_TOO_LARGE code', async () => {
    // A valid PNG header declaring 256 MP; the body never matters because nothing may decode it
    const path = join(dir, 'bomb.png')
    const ihdr = Buffer.alloc(13)
    ihdr.writeUInt32BE(16000, 0); ihdr.writeUInt32BE(16000, 4); ihdr.writeUInt8(8, 8); ihdr.writeUInt8(2, 9)
    const chunk = (type: string, data: Buffer) => {
      const out = Buffer.alloc(12 + data.length)
      out.writeUInt32BE(data.length, 0); out.write(type, 4, 'latin1'); data.copy(out, 8)
      return out
    }
    writeFileSync(path, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', Buffer.alloc(64)), chunk('IEND', Buffer.alloc(0))]))
    const processBefore = processCalls.length
    const metaBefore = metadataCalls
    loggedWarnings.length = 0
    for (const size of [64, 100, 256, 720, 1000, 1280]) {
      const started = performance.now()
      const error = await call(path, size).then(() => null, (e: unknown) => e as { code?: string; message: string })
      expect(performance.now() - started).toBeLessThan(1000)
      expect(error?.code).toBe('IMAGE_TOO_LARGE')
      expect(error?.message).not.toContain(dir)
    }
    expect(processCalls.length).toBe(processBefore)
    expect(metadataCalls).toBe(metaBefore)
    // The log names the extension, never the path
    expect(loggedWarnings.length).toBeGreaterThan(0)
    expect(JSON.stringify(loggedWarnings)).not.toContain(dir)
    expect(JSON.stringify(loggedWarnings)).toContain('.png')
  })

  it('accepts an image just under the cap and refuses one just over it (by pixel count, not by edge)', async () => {
    const wide = join(dir, 'wide.png') // 20000 x 1500 = 30 MP: long edge is huge, pixel count is fine
    const over = join(dir, 'over.png') // 7000 x 6000 = 42 MP
    for (const [path, w, h] of [[wide, 20000, 1500], [over, 7000, 6000]] as const) {
      const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr.writeUInt8(8, 8); ihdr.writeUInt8(2, 9)
      const head = Buffer.alloc(33)
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]).copy(head)
      head.write('IHDR', 12, 'latin1'); ihdr.copy(head, 16)
      writeFileSync(path, head)
    }
    expect((await call(over).then(() => null, (e: { code?: string }) => e))?.code).toBe('IMAGE_TOO_LARGE')
    // Under the cap it proceeds to the decoder, which rejects this header-only stub as invalid: not IMAGE_TOO_LARGE
    const underError = await call(wide).then(() => null, (e: { code?: string; message: string }) => e)
    expect(underError?.code).not.toBe('IMAGE_TOO_LARGE')
  })

  it('still runs the path guards first: an over-cap file outside the allowed directories is access-denied, not IMAGE_TOO_LARGE', async () => {
    await expect(call('/etc/hostname')).rejects.toThrow('Access denied')
  })

  it('refuses a path outside the allowed directories, and a relative path', async () => {
    await expect(call('/etc/hostname')).rejects.toThrow('Failed to read image preview: Access denied')
    await expect(call('relative/pic.png')).rejects.toThrow('Failed to read image preview')
  })

  it('fails cleanly for a file that is not an image, a directory and a missing file', async () => {
    const text = join(dir, 'notes.txt')
    writeFileSync(text, 'hello')
    await expect(call(text)).rejects.toThrow('Failed to read image preview: Not a valid image')
    await expect(call(dir)).rejects.toThrow('Failed to read image preview')
    await expect(call(join(dir, 'nope.png'))).rejects.toThrow('Failed to read image preview')
  })
})
