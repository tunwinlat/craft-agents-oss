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
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    imageProcessor: {
      getMetadata: (b: Buffer) => real.getMetadata(b),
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
    expect((await call(path, 200)).width).toBe(200)
  })

  it('serves a repeat request from the cache without decoding again', async () => {
    const path = await png('cache.png', 1400, 1400)
    const first = await call(path, 500)
    const before = processCalls.length
    expect(await call(path, 500)).toEqual(first)
    expect(processCalls.length).toBe(before)
    await call(path, 501) // another size is another entry
    expect(processCalls.length).toBe(before + 1)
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
