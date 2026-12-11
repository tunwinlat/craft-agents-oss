import { constants } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'

const SKIP = /^(?:\.|node_modules$|target$|dist$|build$|vendor$|coverage$|agents(?:\.override)?\.md$|skills?$|hooks?$|plugins?$|rules$|config\.toml$)|(?:^|[._-])(?:secrets?|credentials?|auth|password|tokens?|apikeys?)(?:[._-]|$)|\.(?:pem|key|p12|pfx|der|jks|sqlite\d*|db)$/i
const MAX_ENTRIES = 900
const MAX_INSPECTED = 8_000
const MAX_BYTES = 3_500_000
const MAX_FILE = 320_000
const MAX_DEPTH = 20

function within(root: string, candidate: string): boolean {
  const rel = relative(root, candidate)
  return !rel || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
}

/** Copy a bounded, non-configuring read-only projection of an already approved working directory. */
export async function snapshotNativeCodexWorkingDirectory(approvedDirectory: string, scratchRoot: string) {
  if (!isAbsolute(approvedDirectory) || !isAbsolute(scratchRoot)) throw new Error('Native Codex needs absolute snapshot paths.')
  const source = await realpath(approvedDirectory)
  const scratch = await realpath(scratchRoot)
  const scratchStat = await lstat(scratch)
  if (!scratchStat.isDirectory() || scratchStat.uid !== process.getuid?.() || (scratchStat.mode & 0o077) !== 0 ||
      within(source, scratch) || within(scratch, source)) {
    throw new Error('Native Codex snapshot needs a separate private scratch directory.')
  }
  const path = await mkdtemp(join(scratch, 'workspace-'))
  let bytes = 0
  let kept = 0
  let entries = 0
  let inspected = 0
  let omitted = 0
  try {
    async function copy(from: string, to: string, depth: number): Promise<void> {
      if (depth > MAX_DEPTH || !within(source, await realpath(from))) { omitted++; return }
      for (const name of (await readdir(from)).sort()) {
        if (++inspected > MAX_INSPECTED) throw new Error('Native Codex workspace exceeds the read-only snapshot limit.')
        if (SKIP.test(name) || entries >= MAX_ENTRIES) { omitted++; continue }
        const sourcePath = join(from, name)
        const targetPath = join(to, name)
        const stat = await lstat(sourcePath)
        if (stat.isDirectory()) {
          entries++
          await mkdir(targetPath, { mode: 0o700 })
          await copy(sourcePath, targetPath, depth + 1)
          continue
        }
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_FILE || bytes + stat.size > MAX_BYTES) { omitted++; continue }
        const file = await open(sourcePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        try {
          const actual = await file.stat()
          if (!actual.isFile() || actual.nlink !== 1 || actual.ino !== stat.ino || actual.dev !== stat.dev ||
              actual.size > MAX_FILE || bytes + actual.size > MAX_BYTES) { omitted++; continue }
          const buffer = Buffer.alloc(actual.size)
          const { bytesRead } = await file.read(buffer, 0, buffer.length, 0)
          const content = buffer.subarray(0, bytesRead)
          // The read-only pilot does not ingest binary workspace artifacts.
          if (content.includes(0)) { omitted++; continue }
          await writeFile(targetPath, content, { mode: 0o600, flag: 'wx' })
          bytes += bytesRead
          kept++
          entries++
        } finally { await file.close() }
      }
    }
    await copy(source, path, 0)
    if (!kept) throw new Error('No readable files fit in the Native Codex workspace snapshot.')
    return { path, kept, omitted, dispose: () => rm(path, { recursive: true, force: true }) }
  } catch (error) {
    await rm(path, { recursive: true, force: true })
    throw error
  }
}
