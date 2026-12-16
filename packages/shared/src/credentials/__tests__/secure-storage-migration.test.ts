/**
 * Legacy credentials.enc (CRAFT01 magic, v2/v1 keys) -> current format (MUSKEG1 magic, v3 key),
 * plus the failure paths around it (short writes, bad backups, quarantine). Synthetic data in temp
 * dirs only.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { createCipheriv, createHash, randomBytes } from 'node:crypto'
import * as fs from 'node:fs'
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync,
  statSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CREDENTIALS_FILE_MAGIC,
  LEGACY_CREDENTIALS_FILE_MAGIC,
  SecureStorageBackend,
  deriveCredentialKeyV1,
  deriveCredentialKeyV2,
  deriveCredentialKeyV3,
} from '../backends/secure-storage.ts'
import type { CredentialId } from '../types.ts'

const MACHINE_ID = 'synthetic-machine-id'
const V1_IDENTITY = { host: 'synthetic-host', username: 'synthetic-user', home: '/home/synthetic' }
const ID: CredentialId = { type: 'llm_api_key', connectionSlug: 'synthetic' }
const SECRET = 'synthetic-secret-value'
const STORE = {
  version: 1,
  credentials: { 'llm_api_key::synthetic': { value: SECRET } },
  metadata: { createdAt: 1, updatedAt: 1 },
}

/** Build a credentials file the way the pre-rename app did (or a v3 file when magic/key say so). */
function buildFile(magic: Buffer, key: (salt: Buffer) => Buffer, salt = randomBytes(32)): Buffer {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key(salt), iv)
  const ciphertext = Buffer.concat([cipher.update(Buffer.from(JSON.stringify(STORE))), cipher.final()])
  const header = Buffer.alloc(64)
  magic.copy(header, 0)
  salt.copy(header, 12)
  return Buffer.concat([header, iv, cipher.getAuthTag(), ciphertext])
}

const legacyV2 = () => buildFile(LEGACY_CREDENTIALS_FILE_MAGIC, (s) => deriveCredentialKeyV2(MACHINE_ID, s))
const legacyV1 = () =>
  buildFile(LEGACY_CREDENTIALS_FILE_MAGIC, (s) =>
    deriveCredentialKeyV1(V1_IDENTITY.host, V1_IDENTITY.username, V1_IDENTITY.home, s))
const sha8 = (b: Buffer) => createHash('sha256').update(b).digest('hex').slice(0, 8)

const isRoot = typeof process.getuid === 'function' && process.getuid() === 0

describe('credentials.enc legacy migration', () => {
  let dir: string
  let file: string
  let warn: ReturnType<typeof spyOn>
  const open = (extra: Partial<ConstructorParameters<typeof SecureStorageBackend>[0]> = {}) =>
    new SecureStorageBackend({ file, machineId: MACHINE_ID, v1Identity: V1_IDENTITY, ...extra })
  const mode = (p: string) => statSync(p).mode & 0o777
  const names = () => readdirSync(dir).sort()
  const quarantined = () => names().filter((n) => n.startsWith('credentials.enc.corrupt-'))

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'secure-storage-migration-'))
    file = join(dir, 'credentials.enc')
    warn = spyOn(console, 'warn').mockImplementation(() => {})
  })
  afterEach(() => {
    spyOn(fs, 'writeSync').mockRestore()
    spyOn(fs, 'renameSync').mockRestore()
    spyOn(fs, 'linkSync').mockRestore()
    spyOn(fs, 'copyFileSync').mockRestore()
    warn.mockRestore()
    chmodSync(dir, 0o700)
    rmSync(dir, { recursive: true, force: true })
  })

  it('migrates a v2 file: still readable, rewritten as v3, original kept in a 0600 backup', async () => {
    const original = legacyV2()
    writeFileSync(file, original, { mode: 0o600 })

    expect((await open().get(ID))?.value).toBe(SECRET)

    expect(readFileSync(file).subarray(0, 8).equals(CREDENTIALS_FILE_MAGIC)).toBe(true)
    const bak = `${file}.legacy-craft-v2.bak`
    expect(readFileSync(bak).equals(original)).toBe(true)
    expect(mode(bak)).toBe(0o600)
    expect(mode(file)).toBe(0o600)
    // A fresh backend reads the migrated file back, and no temp file is left behind.
    expect((await open().get(ID))?.value).toBe(SECRET)
    expect(names()).toEqual(['credentials.enc', 'credentials.enc.legacy-craft-v2.bak'])
  })

  it('migrates a v1 file (hostname-based key)', async () => {
    const original = legacyV1()
    writeFileSync(file, original, { mode: 0o600 })

    expect((await open().get(ID))?.value).toBe(SECRET)

    expect(readFileSync(file).subarray(0, 8).equals(CREDENTIALS_FILE_MAGIC)).toBe(true)
    expect(readFileSync(`${file}.legacy-craft-v1.bak`).equals(original)).toBe(true)
    expect(mode(`${file}.legacy-craft-v1.bak`)).toBe(0o600)
    expect((await open().get(ID))?.value).toBe(SECRET)
  })

  it('second start on a migrated file is a no-op', async () => {
    writeFileSync(file, legacyV2(), { mode: 0o600 })
    await open().get(ID)
    const bytes = readFileSync(file)
    const mtime = statSync(file).mtimeMs
    const bakMtime = statSync(`${file}.legacy-craft-v2.bak`).mtimeMs

    await Bun.sleep(20)
    expect((await open().get(ID))?.value).toBe(SECRET)

    expect(readFileSync(file).equals(bytes)).toBe(true)
    expect(statSync(file).mtimeMs).toBe(mtime)
    expect(statSync(`${file}.legacy-craft-v2.bak`).mtimeMs).toBe(bakMtime)
    expect(names()).toHaveLength(2)
  })

  it('writes new credentials in the v3 format and keeps the old ones', async () => {
    writeFileSync(file, legacyV2(), { mode: 0o600 })
    await open().set({ type: 'llm_api_key', connectionSlug: 'other' }, { value: 'second' })

    const reopened = open()
    expect((await reopened.get(ID))?.value).toBe(SECRET)
    expect((await reopened.get({ type: 'llm_api_key', connectionSlug: 'other' }))?.value).toBe('second')
    expect(readFileSync(file).subarray(0, 8).equals(CREDENTIALS_FILE_MAGIC)).toBe(true)
  })

  it('resolves the machine id once per instance (decrypt and re-encrypt use the same value)', async () => {
    writeFileSync(file, legacyV2(), { mode: 0o600 })
    let reads = 0
    const backend = open({ machineId: () => { reads++; return MACHINE_ID } })

    expect((await backend.get(ID))?.value).toBe(SECRET)
    await backend.set({ type: 'llm_api_key', connectionSlug: 'other' }, { value: 'second' })

    expect(reads).toBe(1)
    expect((await open().get(ID))?.value).toBe(SECRET) // the v3 file used the same id
  })

  it('keeps a symlinked credentials.enc a symlink and puts temp and backup next to the real file', async () => {
    const realDir = join(dir, 'real')
    const linkDir = join(dir, 'link')
    mkdirSync(realDir)
    mkdirSync(linkDir)
    const original = legacyV2()
    writeFileSync(join(realDir, 'credentials.enc'), original, { mode: 0o600 })
    symlinkSync(join(realDir, 'credentials.enc'), join(linkDir, 'credentials.enc'))

    const backend = new SecureStorageBackend({ file: join(linkDir, 'credentials.enc'), machineId: MACHINE_ID })
    expect((await backend.get(ID))?.value).toBe(SECRET)

    expect(lstatSync(join(linkDir, 'credentials.enc')).isSymbolicLink()).toBe(true)
    expect(readdirSync(linkDir)).toEqual(['credentials.enc'])
    expect(readdirSync(realDir).sort()).toEqual(['credentials.enc', 'credentials.enc.legacy-craft-v2.bak'])
    expect(readFileSync(join(realDir, 'credentials.enc')).subarray(0, 8).equals(CREDENTIALS_FILE_MAGIC)).toBe(true)
    expect(readFileSync(join(realDir, 'credentials.enc.legacy-craft-v2.bak')).equals(original)).toBe(true)
  })

  describe('backup', () => {
    it('keeps an existing identical backup and adds nothing', async () => {
      const original = legacyV2()
      writeFileSync(`${file}.legacy-craft-v2.bak`, original, { mode: 0o600 })
      writeFileSync(file, original, { mode: 0o600 })

      expect((await open().get(ID))?.value).toBe(SECRET)

      expect(names()).toEqual(['credentials.enc', 'credentials.enc.legacy-craft-v2.bak'])
      expect(readFileSync(file).subarray(0, 8).equals(CREDENTIALS_FILE_MAGIC)).toBe(true)
    })

    const noHardLinks = () =>
      spyOn(fs, 'linkSync').mockImplementation((() => {
        throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
      }) as typeof fs.linkSync)

    it('without hard links (EPERM) the backup is an exclusive, verified copy at 0600', async () => {
      const original = legacyV2()
      writeFileSync(file, original, { mode: 0o600 })
      noHardLinks()

      expect((await open().get(ID))?.value).toBe(SECRET)

      expect(readFileSync(`${file}.legacy-craft-v2.bak`).equals(original)).toBe(true)
      expect(mode(`${file}.legacy-craft-v2.bak`)).toBe(0o600)
      expect(readFileSync(file).subarray(0, 8).equals(CREDENTIALS_FILE_MAGIC)).toBe(true)
      expect(names()).toEqual(['credentials.enc', 'credentials.enc.legacy-craft-v2.bak'])
      expect(warn).not.toHaveBeenCalled()
    })

    it('without hard links a stale backup is still never overwritten', async () => {
      const original = legacyV2()
      const stale = legacyV2()
      writeFileSync(`${file}.legacy-craft-v2.bak`, stale, { mode: 0o600 })
      writeFileSync(file, original, { mode: 0o600 })
      noHardLinks()

      expect((await open().get(ID))?.value).toBe(SECRET)

      expect(readFileSync(`${file}.legacy-craft-v2.bak`).equals(stale)).toBe(true)
      expect(readFileSync(`${file}.legacy-craft-v2.${sha8(original)}.bak`).equals(original)).toBe(true)
    })

    it('without hard links a copy that does not match is removed and the migration is skipped', async () => {
      const original = legacyV2()
      writeFileSync(file, original, { mode: 0o600 })
      noHardLinks()
      const real = fs.copyFileSync
      spyOn(fs, 'copyFileSync').mockImplementation(((from: string, to: string, flags?: number) => {
        real(from, to, flags)
        fs.truncateSync(to, 100) // e.g. a silently truncated copy
      }) as typeof fs.copyFileSync)

      expect((await open().get(ID))?.value).toBe(SECRET)

      expect(readFileSync(file).equals(original)).toBe(true)
      expect(names()).toEqual(['credentials.enc'])
      expect(warn).toHaveBeenCalledTimes(1)
    })

    it('a stale backup (other bytes) is kept and the original goes to a hash-named backup', async () => {
      const stale = legacyV2() // an earlier upgrade/rollback cycle's file
      const original = legacyV2()
      writeFileSync(`${file}.legacy-craft-v2.bak`, stale, { mode: 0o600 })
      writeFileSync(file, original, { mode: 0o600 })

      expect((await open().get(ID))?.value).toBe(SECRET)

      const hashed = `${file}.legacy-craft-v2.${sha8(original)}.bak`
      expect(readFileSync(`${file}.legacy-craft-v2.bak`).equals(stale)).toBe(true)
      expect(readFileSync(hashed).equals(original)).toBe(true)
      expect(mode(hashed)).toBe(0o600)
      expect(readFileSync(file).subarray(0, 8).equals(CREDENTIALS_FILE_MAGIC)).toBe(true)
      expect(names()).toHaveLength(3)
    })

    it('a truncated backup is kept and the full original goes to a hash-named backup', async () => {
      const original = legacyV2()
      writeFileSync(`${file}.legacy-craft-v2.bak`, original.subarray(0, 40), { mode: 0o600 })
      writeFileSync(file, original, { mode: 0o600 })

      expect((await open().get(ID))?.value).toBe(SECRET)

      expect(readFileSync(`${file}.legacy-craft-v2.bak`)).toHaveLength(40)
      expect(readFileSync(`${file}.legacy-craft-v2.${sha8(original)}.bak`).equals(original)).toBe(true)
      expect(readFileSync(file).subarray(0, 8).equals(CREDENTIALS_FILE_MAGIC)).toBe(true)
    })

    it('does not migrate when both backup names are taken by other bytes (legacy file stays)', async () => {
      const original = legacyV2()
      writeFileSync(`${file}.legacy-craft-v2.bak`, 'one', { mode: 0o600 })
      writeFileSync(`${file}.legacy-craft-v2.${sha8(original)}.bak`, 'two', { mode: 0o600 })
      writeFileSync(file, original, { mode: 0o600 })

      expect((await open().get(ID))?.value).toBe(SECRET)

      expect(readFileSync(file).equals(original)).toBe(true)
      expect(readFileSync(`${file}.legacy-craft-v2.bak`, 'utf8')).toBe('one')
      expect(readFileSync(`${file}.legacy-craft-v2.${sha8(original)}.bak`, 'utf8')).toBe('two')
      expect(names().filter((n) => n.endsWith('.tmp'))).toEqual([])
    })
  })

  describe('write failures during migration keep the legacy file and the credentials', () => {
    /** Make the nth writeSync call (0-based) misbehave: `short` stops after 2048 bytes, `lie` reports a full write. */
    function breakWrite(nth: number, kind: 'short' | 'lie') {
      const real = fs.writeSync
      let call = 0
      spyOn(fs, 'writeSync').mockImplementation(((fd: number, buf: Buffer, off: number, len: number) => {
        if (call++ !== nth) return real(fd, buf, off, len)
        if (kind === 'lie') {
          real(fd, buf, off, Math.floor(len / 2))
          return len
        }
        real(fd, buf, off, Math.min(len, 2048)) // e.g. ENOSPC or a file-size limit: no error, fewer bytes
        return 0
      }) as typeof fs.writeSync)
    }

    for (const [label, nth, kind] of [
      ['short write of the backup', 0, 'short'],
      ['short write of the new file', 1, 'short'],
      ['misreported write of the backup', 0, 'lie'],
      ['misreported write of the new file', 1, 'lie'],
    ] as const) {
      it(`${label}: original intact, credentials returned, next start migrates`, async () => {
        const original = legacyV2()
        writeFileSync(file, original, { mode: 0o600 })
        breakWrite(nth, kind)

        expect((await open().get(ID))?.value).toBe(SECRET)

        expect(readFileSync(file).equals(original)).toBe(true)
        expect(names().filter((n) => n.endsWith('.tmp'))).toEqual([])
        expect(warn).toHaveBeenCalledTimes(1)
        // Any backup that was published is complete.
        const bak = `${file}.legacy-craft-v2.bak`
        if (existsSync(bak)) expect(readFileSync(bak).equals(original)).toBe(true)

        spyOn(fs, 'writeSync').mockRestore()
        expect((await open().get(ID))?.value).toBe(SECRET)
        expect(readFileSync(file).subarray(0, 8).equals(CREDENTIALS_FILE_MAGIC)).toBe(true)
        expect(readFileSync(bak).equals(original)).toBe(true)
        expect((await open().get(ID))?.value).toBe(SECRET)
      })
    }

    it('a failed rename removes the temp file and leaves the legacy file intact', async () => {
      const original = legacyV2()
      writeFileSync(file, original, { mode: 0o600 })
      const real = fs.renameSync
      spyOn(fs, 'renameSync').mockImplementation(((from: string, to: string) => {
        if (String(to).endsWith('credentials.enc')) throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' })
        return real(from, to)
      }) as typeof fs.renameSync)

      expect((await open().get(ID))?.value).toBe(SECRET)

      expect(readFileSync(file).equals(original)).toBe(true)
      expect(names().filter((n) => n.endsWith('.tmp'))).toEqual([])
      expect(warn).toHaveBeenCalledTimes(1)
    })

    it('a rename onto a directory fails and removes the temp file', async () => {
      mkdirSync(file)

      await expect(open().set(ID, { value: SECRET })).rejects.toThrow()

      expect(names()).toEqual(['credentials.enc'])
      expect(statSync(file).isDirectory()).toBe(true)
    })

    it.skipIf(isRoot)('read-only directory: credentials still returned, nothing written, retried later', async () => {
      const original = legacyV2()
      writeFileSync(file, original, { mode: 0o600 })
      chmodSync(dir, 0o500) // no backup, no temp file, no rename

      expect((await open().get(ID))?.value).toBe(SECRET)

      expect(warn).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(warn.mock.calls)).not.toContain(SECRET)
      expect(readFileSync(file).equals(original)).toBe(true)
      expect(names()).toEqual(['credentials.enc'])

      chmodSync(dir, 0o700)
      expect((await open().get(ID))?.value).toBe(SECRET)
      expect(readFileSync(file).subarray(0, 8).equals(CREDENTIALS_FILE_MAGIC)).toBe(true)
      expect(readFileSync(`${file}.legacy-craft-v2.bak`).equals(original)).toBe(true)
    })
  })

  describe('unreadable files are quarantined, not deleted', () => {
    const cases: Array<[string, string, () => Buffer]> = [
      ['short', 'file under the header size', () => randomBytes(50)],
      ['unknown-magic', 'unknown magic', () => Buffer.concat([Buffer.from('OTHER99\0'), randomBytes(200)])],
      ['no-key', 'legacy magic that decrypts under no key version', () => Buffer.concat([LEGACY_CREDENTIALS_FILE_MAGIC, randomBytes(200)])],
      ['no-key', 'legacy file from another machine', () => buildFile(LEGACY_CREDENTIALS_FILE_MAGIC, (s) => deriveCredentialKeyV2('other-machine', s))],
      ['no-key', 'v3 file that fails to decrypt', () => buildFile(CREDENTIALS_FILE_MAGIC, (s) => deriveCredentialKeyV3('other-machine', s))],
    ]
    for (const [reason, label, make] of cases) {
      it(`${reason}: ${label}`, async () => {
        const bytes = make()
        writeFileSync(file, bytes, { mode: 0o600 })

        expect(await open().get(ID)).toBeNull()

        expect(existsSync(file)).toBe(false)
        const [q, ...rest] = quarantined()
        expect(rest).toEqual([])
        expect(q).toMatch(/^credentials\.enc\.corrupt-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z-[0-9a-f]{6}$/)
        expect(readFileSync(join(dir, q!)).equals(bytes)).toBe(true)
        expect(mode(join(dir, q!))).toBe(0o600)
        expect(names()).toEqual([q!]) // no .bak, no migrated file, no temp file
        expect(warn).toHaveBeenCalledTimes(1)
        const line = String(warn.mock.calls[0]![0])
        expect(line).toContain(`(${reason})`)
        expect(line).toContain(join(dir, q!))
      })
    }

    it('never prunes: with a flapping machine id the original file survives and still decrypts', async () => {
      await open({ machineId: 'machine-A' }).set(ID, { value: SECRET })
      const original = readFileSync(file)

      // Each start with the other id cannot read the file, quarantines it and writes a fresh one.
      const starts = 8
      for (let i = 1; i <= starts; i++) {
        const backend = open({ machineId: i % 2 === 1 ? 'machine-B' : 'machine-A' })
        expect(await backend.get(ID)).toBeNull()
        await backend.set({ type: 'llm_api_key', connectionSlug: `n${i}` }, { value: `v${i}` })
      }

      const kept = quarantined()
      expect(kept).toHaveLength(starts)
      const originalCopy = kept.find((n) => readFileSync(join(dir, n)).equals(original))
      expect(originalCopy).toBeDefined()
      const recovered = new SecureStorageBackend({ file: join(dir, originalCopy!), machineId: 'machine-A' })
      expect((await recovered.get(ID))?.value).toBe(SECRET)
    })

    it('does not quarantine a good file another process put in place while this one was decrypting', async () => {
      writeFileSync(file, Buffer.concat([LEGACY_CREDENTIALS_FILE_MAGIC, randomBytes(200)]), { mode: 0o600 })
      const good = buildFile(CREDENTIALS_FILE_MAGIC, (s) => deriveCredentialKeyV3(MACHINE_ID, s))
      let swapped = false
      const backend = open({
        machineId: () => { // called while this process decrypts the unreadable file
          if (!swapped) { swapped = true; writeFileSync(file, good, { mode: 0o600 }) }
          return MACHINE_ID
        },
      })

      expect((await backend.get(ID))?.value).toBe(SECRET)

      expect(quarantined()).toEqual([])
      expect(readFileSync(file).equals(good)).toBe(true)
      expect(warn).not.toHaveBeenCalled()
    })

    it('reloading a replaced v3 file with a different salt derives a new key (no quarantine of the good file)', async () => {
      // Unreadable v3 file (another machine); the key for its salt gets cached while decrypting it.
      writeFileSync(file, buildFile(CREDENTIALS_FILE_MAGIC, (s) => deriveCredentialKeyV3('other-machine', s)), { mode: 0o600 })
      const good = buildFile(CREDENTIALS_FILE_MAGIC, (s) => deriveCredentialKeyV3(MACHINE_ID, s)) // fresh random salt
      let swapped = false
      const backend = open({
        machineId: () => {
          if (!swapped) { swapped = true; writeFileSync(`${file}.swap`, good, { mode: 0o600 }); fs.renameSync(`${file}.swap`, file) }
          return MACHINE_ID
        },
      })

      expect((await backend.get(ID))?.value).toBe(SECRET)

      expect(readFileSync(file).equals(good)).toBe(true)
      expect(names()).toEqual(['credentials.enc'])
      expect(warn).not.toHaveBeenCalled()
    })

    it('after quarantine the next write starts a fresh v3 file', async () => {
      writeFileSync(file, randomBytes(50), { mode: 0o600 })
      const backend = open()
      expect(await backend.get(ID)).toBeNull()
      await backend.set(ID, { value: SECRET })

      expect((await open().get(ID))?.value).toBe(SECRET)
      expect(quarantined()).toHaveLength(1)
    })
  })

  it('sweeps temp files older than an hour on load and leaves fresh and unrelated ones', async () => {
    const stale = join(dir, 'credentials.enc.4242.deadbeef.tmp')
    const fresh = join(dir, 'credentials.enc.4243.cafef00d.tmp')
    const unrelated = join(dir, 'other.1.tmp')
    for (const p of [stale, fresh, unrelated]) writeFileSync(p, 'x', { mode: 0o600 })
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000)
    utimesSync(stale, twoHoursAgo, twoHoursAgo)
    utimesSync(unrelated, twoHoursAgo, twoHoursAgo)

    expect(await open().get(ID)).toBeNull()

    expect(names()).toEqual(['credentials.enc.4243.cafef00d.tmp', 'other.1.tmp'])
  })
})

describe('credentials.enc location', () => {
  it('follows CRAFT_CONFIG_DIR: the backup lands next to the migrated file', () => {
    const configDir = mkdtempSync(join(tmpdir(), 'secure-storage-config-dir-'))
    try {
      const modulePath = join(import.meta.dir, '..', 'backends', 'secure-storage.ts')
      const script = `
        import { createCipheriv, randomBytes } from 'node:crypto'
        import { writeFileSync } from 'node:fs'
        import { join } from 'node:path'
        const m = await import(${JSON.stringify(modulePath)})
        const salt = randomBytes(32), iv = randomBytes(12)
        const c = createCipheriv('aes-256-gcm', m.deriveCredentialKeyV2(m.getStableMachineId(), salt), iv)
        const body = Buffer.concat([c.update(JSON.stringify(${JSON.stringify(STORE)})), c.final()])
        const header = Buffer.alloc(64); m.LEGACY_CREDENTIALS_FILE_MAGIC.copy(header, 0); salt.copy(header, 12)
        writeFileSync(join(process.env.CRAFT_CONFIG_DIR, 'credentials.enc'), Buffer.concat([header, iv, c.getAuthTag(), body]), { mode: 0o600 })
        const got = await new m.SecureStorageBackend().get({ type: 'llm_api_key', connectionSlug: 'synthetic' })
        console.log(got.value)
      `
      const proc = Bun.spawnSync([process.execPath, '-e', script], {
        env: { ...process.env, CRAFT_CONFIG_DIR: configDir },
      })
      expect(proc.stderr.toString()).toBe('')
      expect(proc.stdout.toString().trim()).toBe(SECRET)
      expect(readdirSync(configDir).sort()).toEqual(['credentials.enc', 'credentials.enc.legacy-craft-v2.bak'])
      expect(readFileSync(join(configDir, 'credentials.enc')).subarray(0, 8).equals(CREDENTIALS_FILE_MAGIC)).toBe(true)
    } finally {
      rmSync(configDir, { recursive: true, force: true })
    }
  })
})
