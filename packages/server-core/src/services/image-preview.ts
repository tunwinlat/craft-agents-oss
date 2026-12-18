/**
 * Inline image preview tier (`file:readImagePreview`).
 *
 * Markdown images in a transcript used to arrive as the full file in a base64 data URL, so a few
 * retina screenshots or generated images cost tens of megabytes on the wire and as decoded bitmaps in
 * the renderer. This builds a bounded copy instead: at most `maxSize` px on the long edge, never
 * upscaled, with the source's own dimensions so the renderer can reserve the aspect ratio. The full
 * file stays available through `file:readDataUrl` for the lightbox.
 *
 * Encoding rule (the `ImageProcessor` writes only PNG and JPEG, so no WebP):
 *  - The source fits within `maxSize` and is a small PNG/JPEG/GIF/WebP: return its bytes untouched.
 *    Re-encoding would cost time and could grow it, and a GIF keeps its animation.
 *  - Source cannot carry transparency (JPEG, or a PNG without an alpha channel or tRNS chunk): JPEG,
 *    quality 80. A photo or screenshot is several times smaller than as PNG.
 *  - Anything else (PNG with alpha, GIF, WebP, AVIF, BMP, ...): PNG, so transparency is kept. We
 *    can't tell that an RGBA PNG is fully opaque without decoding its pixels, so such screenshots
 *    stay PNG; they are still resized.
 *  - When the source already fits and is a PNG/JPEG/GIF/WebP, the original bytes win if they are not
 *    larger than the re-encoded copy.
 *
 * This module does no access checks: callers authorize the path first (see the file handlers).
 */

import { readFile, stat } from 'node:fs/promises'
import type { ImagePreviewResult } from '@craft-agent/shared/protocol'
import type { ImageProcessor } from '../runtime/platform'

export const IMAGE_PREVIEW_DEFAULT_SIZE = 720
export const IMAGE_PREVIEW_MIN_SIZE = 64
export const IMAGE_PREVIEW_MAX_SIZE = 1280
export const IMAGE_PREVIEW_JPEG_QUALITY = 80
/** Sources up to this size that already fit are returned as they are, without decoding them. */
const PASS_THROUGH_MAX_BYTES = 128 * 1024
/** A preview decodes the whole source, so refuse files that could exhaust memory. */
export const IMAGE_PREVIEW_MAX_SOURCE_BYTES = 64 * 1024 * 1024

/** Clamp a client-supplied size to [64, 1280]; anything that isn't a finite number gets the default. */
export function clampImagePreviewSize(maxSize: unknown): number {
  if (typeof maxSize !== 'number' || !Number.isFinite(maxSize)) return IMAGE_PREVIEW_DEFAULT_SIZE
  return Math.max(IMAGE_PREVIEW_MIN_SIZE, Math.min(IMAGE_PREVIEW_MAX_SIZE, Math.floor(maxSize)))
}

type SourceFormat = 'png' | 'jpeg' | 'gif' | 'webp' | 'other'

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

function detectFormat(b: Buffer): SourceFormat {
  if (b.length >= 8 && PNG_SIGNATURE.every((v, i) => b[i] === v)) return 'png'
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg'
  if (b.length >= 6 && b.toString('latin1', 0, 4) === 'GIF8') return 'gif'
  if (b.length >= 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'webp'
  return 'other'
}

/** True when a PNG has an alpha channel (colour type 4 or 6) or a tRNS chunk (transparent palette/colour key). */
function pngMayBeTransparent(b: Buffer): boolean {
  if (b.length < 26) return true // Can't tell: keep PNG
  const colorType = b[25]!
  if (colorType === 4 || colorType === 6) return true
  // tRNS sits between IHDR and the first IDAT
  let offset = 8
  while (offset + 8 <= b.length) {
    const length = b.readUInt32BE(offset)
    const type = b.toString('latin1', offset + 4, offset + 8)
    if (type === 'tRNS') return true
    if (type === 'IDAT' || type === 'IEND') return false
    offset += 12 + length
  }
  return true
}

function canBeOpaque(format: SourceFormat, source: Buffer): boolean {
  if (format === 'jpeg') return true
  if (format === 'png') return !pngMayBeTransparent(source)
  return false
}

const PASS_THROUGH_MIME: Partial<Record<SourceFormat, string>> = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
}

/**
 * Build the preview of the image at `safePath` (already authorized by the caller).
 * Throws "Not a valid image" for input the processor cannot decode.
 */
export async function buildImagePreview(
  safePath: string,
  maxSize: number,
  imageProcessor: ImageProcessor,
): Promise<ImagePreviewResult> {
  const info = await stat(safePath)
  if (!info.isFile()) throw new Error('Not a file')
  if (info.size > IMAGE_PREVIEW_MAX_SOURCE_BYTES) {
    throw new Error(`Image is too large to preview (${Math.round(info.size / 1024 / 1024)} MB)`)
  }
  const source = await readFile(safePath)
  const meta = await imageProcessor.getMetadata(source)
  if (!meta || !(meta.width > 0) || !(meta.height > 0)) throw new Error('Not a valid image')

  const format = detectFormat(source)
  const passThroughMime = PASS_THROUGH_MIME[format]
  const fits = meta.width <= maxSize && meta.height <= maxSize
  const toResult = (bytes: Buffer, mime: string, width: number, height: number): ImagePreviewResult => ({
    dataUrl: `data:${mime};base64,${bytes.toString('base64')}`,
    mime,
    width,
    height,
    sourceWidth: meta.width,
    sourceHeight: meta.height,
  })

  if (fits && passThroughMime && source.length <= PASS_THROUGH_MAX_BYTES) {
    return toResult(source, passThroughMime, meta.width, meta.height)
  }

  const asJpeg = canBeOpaque(format, source)
  const encoded = await imageProcessor.process(source, {
    // Never upscale: a source that fits is only re-encoded
    ...(fits ? {} : { resize: { width: maxSize, height: maxSize }, fit: 'inside' as const }),
    format: asJpeg ? 'jpeg' : 'png',
    ...(asJpeg ? { quality: IMAGE_PREVIEW_JPEG_QUALITY } : {}),
  })

  if (fits && passThroughMime && source.length <= encoded.length) {
    return toResult(source, passThroughMime, meta.width, meta.height)
  }
  // The processor's rounding decides the final size, so ask it rather than compute it
  const outMeta = await imageProcessor.getMetadata(encoded)
  const scale = fits ? 1 : Math.min(maxSize / meta.width, maxSize / meta.height)
  return toResult(
    encoded,
    asJpeg ? 'image/jpeg' : 'image/png',
    outMeta?.width ?? Math.max(1, Math.round(meta.width * scale)),
    outMeta?.height ?? Math.max(1, Math.round(meta.height * scale)),
  )
}
