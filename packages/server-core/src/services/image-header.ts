/**
 * Read an image's pixel dimensions from its first bytes, without decoding any pixels.
 *
 * The preview handlers use this to refuse a decompression bomb (a 1 MB PNG that is 16000x16000)
 * BEFORE the image processor sees it: `sharp` and Electron's `nativeImage` both pay for the full
 * bitmap, and `nativeImage` does it on the main process.
 *
 * Supported: PNG (IHDR), JPEG (any SOFn), GIF (logical screen), WebP (VP8, VP8L, VP8X), BMP (DIB
 * header) and ISO-BMFF stills (AVIF/HEIC, the `ispe` property). Anything else returns `null`.
 */

import { open } from 'node:fs/promises'

/** Bytes read from the start of the file. Enough for any header and for the SOF after large EXIF/ICC blocks. */
export const IMAGE_HEADER_READ_BYTES = 512 * 1024

export interface ImageHeaderSize {
  width: number
  height: number
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

function pngSize(b: Buffer): ImageHeaderSize | null {
  // 8 signature + 4 length + 'IHDR' + width + height
  if (b.length < 24 || b.toString('latin1', 12, 16) !== 'IHDR') return null
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) }
}

function jpegSize(b: Buffer): ImageHeaderSize | null {
  let offset = 2
  while (offset + 4 <= b.length) {
    if (b[offset] !== 0xff) return null
    let marker = b[offset + 1]!
    // Fill bytes: any number of 0xFF may precede the marker code
    while (marker === 0xff && offset + 2 < b.length) { offset++; marker = b[offset + 1]! }
    offset += 2
    // Standalone markers have no length: SOI, TEM, RSTn
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
    if (marker === 0xd9 || marker === 0xda) return null // EOI / start of scan before any SOF
    if (offset + 2 > b.length) return null
    const length = b.readUInt16BE(offset)
    if (length < 2) return null
    // SOF0-SOF15, except DHT (C4), JPG (C8) and DAC (CC)
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (offset + 7 > b.length) return null
      return { height: b.readUInt16BE(offset + 3), width: b.readUInt16BE(offset + 5) }
    }
    offset += length
  }
  return null
}

function gifSize(b: Buffer): ImageHeaderSize | null {
  if (b.length < 10) return null
  return { width: b.readUInt16LE(6), height: b.readUInt16LE(8) }
}

function webpSize(b: Buffer): ImageHeaderSize | null {
  if (b.length < 30) return null
  const chunk = b.toString('latin1', 12, 16)
  if (chunk === 'VP8X') {
    return { width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) }
  }
  if (chunk === 'VP8L') {
    if (b[20] !== 0x2f) return null
    const bits = b.readUInt32LE(21)
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
  }
  if (chunk === 'VP8 ') {
    // Frame tag (3 bytes) then start code 9d 01 2a, then 14-bit width and height
    if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null
    return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff }
  }
  return null
}

function bmpSize(b: Buffer): ImageHeaderSize | null {
  if (b.length < 26) return null
  const dibSize = b.readUInt32LE(14)
  if (dibSize === 12) return { width: b.readUInt16LE(18), height: b.readUInt16LE(20) } // BITMAPCOREHEADER
  if (dibSize < 40) return null
  return { width: Math.abs(b.readInt32LE(18)), height: Math.abs(b.readInt32LE(22)) } // height < 0: top-down
}

/** AVIF/HEIC: the first `ispe` (image spatial extents) box in the `meta` box carries the size. */
function isoBmffSize(b: Buffer): ImageHeaderSize | null {
  const at = b.indexOf('ispe', 0, 'latin1')
  // box: size(4) 'ispe'(4) version+flags(4) width(4) height(4)
  if (at < 4 || at + 16 > b.length) return null
  return { width: b.readUInt32BE(at + 8), height: b.readUInt32BE(at + 12) }
}

/** Dimensions from the header bytes in `head` (the start of the file), or `null` when unknown/unsupported. */
export function parseImageHeaderSize(head: Buffer): ImageHeaderSize | null {
  let size: ImageHeaderSize | null = null
  if (head.length >= 8 && PNG_SIGNATURE.every((v, i) => head[i] === v)) size = pngSize(head)
  else if (head.length >= 4 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) size = jpegSize(head)
  else if (head.length >= 6 && head.toString('latin1', 0, 4) === 'GIF8') size = gifSize(head)
  else if (head.length >= 12 && head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WEBP') size = webpSize(head)
  else if (head.length >= 2 && head[0] === 0x42 && head[1] === 0x4d) size = bmpSize(head)
  else if (head.length >= 12 && head.toString('latin1', 4, 8) === 'ftyp') size = isoBmffSize(head)
  return size && size.width > 0 && size.height > 0 ? size : null
}

/** Read the first bytes of `path` and return its header dimensions (`null` when not recognised). */
export async function readImageHeaderSize(path: string): Promise<ImageHeaderSize | null> {
  const handle = await open(path, 'r')
  try {
    const buf = Buffer.alloc(IMAGE_HEADER_READ_BYTES)
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0)
    return parseImageHeaderSize(buf.subarray(0, bytesRead))
  } finally {
    await handle.close()
  }
}
