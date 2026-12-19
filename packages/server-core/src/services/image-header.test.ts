import { afterAll, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import sharp from 'sharp'
import { parseImageHeaderSize, readImageHeaderSize } from './image-header'
import { IMAGE_PREVIEW_MAX_PIXELS, assertImagePixelsWithinLimit, isImageTooLargeError } from './image-preview'

const dir = mkdtempSync(join(tmpdir(), 'image-header-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

const solid = (w: number, h: number) =>
  sharp({ create: { width: w, height: h, channels: 3, background: { r: 200, g: 30, b: 90 } } })

describe('parseImageHeaderSize', () => {
  it('reads PNG, JPEG, GIF and WebP written by sharp', async () => {
    const png = await solid(123, 45).png().toBuffer()
    const jpeg = await solid(321, 99).jpeg().toBuffer()
    const progressive = await solid(77, 55).jpeg({ progressive: true }).toBuffer()
    const gif = await solid(31, 17).gif().toBuffer()
    const webp = await solid(65, 33).webp().toBuffer()
    const webpLossless = await solid(40, 22).webp({ lossless: true }).toBuffer()
    expect(parseImageHeaderSize(png)).toEqual({ width: 123, height: 45 })
    expect(parseImageHeaderSize(jpeg)).toEqual({ width: 321, height: 99 })
    expect(parseImageHeaderSize(progressive)).toEqual({ width: 77, height: 55 })
    expect(parseImageHeaderSize(gif)).toEqual({ width: 31, height: 17 })
    expect(parseImageHeaderSize(webp)).toEqual({ width: 65, height: 33 })
    expect(parseImageHeaderSize(webpLossless)).toEqual({ width: 40, height: 22 })
  })

  it('reads BMP (bottom-up and top-down) and AVIF', async () => {
    const bmp = Buffer.alloc(54)
    bmp.write('BM', 0, 'latin1'); bmp.writeUInt32LE(40, 14); bmp.writeInt32LE(300, 18); bmp.writeInt32LE(-200, 22)
    expect(parseImageHeaderSize(bmp)).toEqual({ width: 300, height: 200 })
    const avif = await solid(48, 24).avif({ effort: 0 }).toBuffer()
    expect(parseImageHeaderSize(avif)).toEqual({ width: 48, height: 24 })
  })

  it('finds a JPEG size after a large APP segment', async () => {
    const jpeg = await solid(10, 10).jpeg().toBuffer()
    const app = Buffer.alloc(2 + 2 + 60000); app[0] = 0xff; app[1] = 0xe1; app.writeUInt16BE(60002, 2)
    const padded = Buffer.concat([jpeg.subarray(0, 2), app, jpeg.subarray(2)])
    expect(parseImageHeaderSize(padded)).toEqual({ width: 10, height: 10 })
  })

  it('returns null for text, truncated and zero-sized headers', () => {
    expect(parseImageHeaderSize(Buffer.from('hello world, not an image'))).toBeNull()
    expect(parseImageHeaderSize(Buffer.alloc(0))).toBeNull()
    expect(parseImageHeaderSize(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]))).toBeNull()
    expect(parseImageHeaderSize(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00]))).toBeNull()
    expect(parseImageHeaderSize(Buffer.from('GIF89a\0\0\0\0'))).toBeNull() // 0x0
  })
})

describe('assertImagePixelsWithinLimit', () => {
  it('passes a normal image and refuses over the cap with IMAGE_TOO_LARGE', async () => {
    const ok = join(dir, 'ok.png')
    writeFileSync(ok, await solid(800, 600).png().toBuffer())
    expect(await readImageHeaderSize(ok)).toEqual({ width: 800, height: 600 })
    expect(await assertImagePixelsWithinLimit(ok)).toEqual({ width: 800, height: 600 })

    const big = join(dir, 'big.gif') // a GIF header is enough: logical screen 10000 x 5000 = 50 MP
    const gif = Buffer.alloc(13); gif.write('GIF89a', 0, 'latin1'); gif.writeUInt16LE(10000, 6); gif.writeUInt16LE(5000, 8)
    writeFileSync(big, gif)
    expect(10000 * 5000).toBeGreaterThan(IMAGE_PREVIEW_MAX_PIXELS)
    const error = await assertImagePixelsWithinLimit(big).then(() => null, (e) => e)
    expect(isImageTooLargeError(error)).toBe(true)
    expect(error.code).toBe('IMAGE_TOO_LARGE')
    expect(error.message).not.toContain(dir)
  })

  it('fails closed on an unreadable header unless allowUnknown is set', async () => {
    const text = join(dir, 'notes.txt')
    writeFileSync(text, 'hello')
    await expect(assertImagePixelsWithinLimit(text)).rejects.toThrow('Not a valid image')
    expect(await assertImagePixelsWithinLimit(text, { allowUnknown: true })).toBeNull()
  })
})
