import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { gzipSync } from 'zlib'
import { create } from 'tar'
import { extractArchive } from '../install.ts'

// Minimal ustar writer, so the tests can build archives that `tar.create()` refuses to make
// (`..` paths, absolute paths, files behind a symlink).
type RawEntry = { name: string; type?: 'file' | 'symlink'; body?: string; linkname?: string; mode?: number }

function header(entry: RawEntry, size: number): Uint8Array {
  const block = new Uint8Array(512)
  const put = (offset: number, length: number, value: string) => {
    const bytes = new TextEncoder().encode(value)
    if (bytes.length > length) throw new Error(`field too long: ${value}`)
    block.set(bytes, offset)
  }
  const octal = (value: number, length: number) => value.toString(8).padStart(length - 1, '0') + '\0'
  put(0, 100, entry.name)
  put(100, 8, octal(entry.mode ?? 0o644, 8))
  put(108, 8, octal(0, 8))
  put(116, 8, octal(0, 8))
  put(124, 12, octal(size, 12))
  put(136, 12, octal(Math.floor(Date.now() / 1000), 12))
  put(148, 8, '        ')
  put(156, 1, entry.type === 'symlink' ? '2' : '0')
  if (entry.linkname) put(157, 100, entry.linkname)
  put(257, 6, 'ustar\0')
  put(263, 2, '00')
  const sum = block.reduce((total, byte) => total + byte, 0)
  put(148, 8, sum.toString(8).padStart(6, '0') + '\0 ')
  return block
}

function rawTarGz(entries: RawEntry[]): ArrayBuffer {
  const chunks: Uint8Array[] = []
  for (const entry of entries) {
    const body = new TextEncoder().encode(entry.body ?? '')
    chunks.push(header(entry, entry.type === 'symlink' ? 0 : body.length))
    if (entry.type !== 'symlink' && body.length > 0) {
      const padded = new Uint8Array(Math.ceil(body.length / 512) * 512)
      padded.set(body)
      chunks.push(padded)
    }
  }
  chunks.push(new Uint8Array(1024))
  const tarBytes = Buffer.concat(chunks)
  const gz = gzipSync(tarBytes)
  return gz.buffer.slice(gz.byteOffset, gz.byteOffset + gz.byteLength) as ArrayBuffer
}

let root: string
let destination: string
let outside: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'craft-install-test-'))
  destination = join(root, 'dest')
  outside = join(root, 'outside')
  mkdirSync(destination)
  mkdirSync(outside)
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('extractArchive (tar 8)', () => {
  it('extracts a gzipped archive and keeps file modes', async () => {
    const source = join(root, 'source')
    mkdirSync(source)
    writeFileSync(join(source, 'craft'), '#!/bin/sh\necho ok\n', { mode: 0o755 })
    writeFileSync(join(source, 'README.txt'), 'hello')
    // Uncompressed create() + zlib: tar 8's own gzip codec needs a web-stream API Bun lacks.
    const tarBytes = new Uint8Array(await new Response(create({ cwd: source }, ['craft', 'README.txt'])).arrayBuffer())
    const gz = gzipSync(tarBytes)
    const archive = gz.buffer.slice(gz.byteOffset, gz.byteOffset + gz.byteLength) as ArrayBuffer

    await extractArchive({ archiveData: archive, destination })

    expect(readFileSync(join(destination, 'craft'), 'utf8')).toBe('#!/bin/sh\necho ok\n')
    expect(readFileSync(join(destination, 'README.txt'), 'utf8')).toBe('hello')
    if (process.platform !== 'win32') {
      expect(statSync(join(destination, 'craft')).mode & 0o111).not.toBe(0)
    }
  })

  it('refuses entries that climb out of the destination with ..', async () => {
    const archive = rawTarGz([
      { name: '../outside/escaped.txt', body: 'pwned' },
      { name: 'ok.txt', body: 'fine' },
    ])

    await extractArchive({ archiveData: archive, destination })

    expect(existsSync(join(outside, 'escaped.txt'))).toBe(false)
    expect(readFileSync(join(destination, 'ok.txt'), 'utf8')).toBe('fine')
  })

  it('does not write absolute paths outside the destination', async () => {
    const target = join(outside, 'absolute.txt')
    const archive = rawTarGz([{ name: target, body: 'pwned' }])

    await extractArchive({ archiveData: archive, destination })

    expect(existsSync(target)).toBe(false)
  })

  it.skipIf(process.platform === 'win32')('refuses to write through a symlink that points outside', async () => {
    const archive = rawTarGz([
      { name: 'link', type: 'symlink', linkname: outside },
      { name: 'link/through-link.txt', body: 'pwned' },
    ])

    await extractArchive({ archiveData: archive, destination })

    expect(existsSync(join(outside, 'through-link.txt'))).toBe(false)
  })

  it('rejects data that is not an archive', async () => {
    const garbage = new TextEncoder().encode('not a tarball at all'.repeat(40))
    await expect(extractArchive({ archiveData: garbage.buffer as ArrayBuffer, destination })).rejects.toThrow()
  })
})
