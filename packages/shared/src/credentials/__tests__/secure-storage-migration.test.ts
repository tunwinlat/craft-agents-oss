/**
 * Legacy credentials.enc (CRAFT01 magic, v2/v1 keys) -> current format (MUSKEG1 magic, v3 key).
 * Synthetic data in temp dirs only.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import { createCipheriv, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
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
const STORE = {
  version: 1,
  credentials: { 'llm_api_key::synthetic': { value: 'synthetic-secret-value' } },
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

const isRoot = typeof process.getuid === 'function' && process.getuid() === 0

describe('credentials.enc legacy migration', () => {
  let dir: string
  let file: string
  const open = () => new SecureStorageBackend({ file, machineId: MACHINE_ID, v1Identity: V1_IDENTITY })
  const mode = (p: string) => statSync(p).mode & 0o777

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'secure-storage-migration-'))
    file = join(dir, 'credentials.enc')
  })
  afterEach(() => {
    chmodSync(dir, 0o700)
    rmSync(dir, { recursive: true, force: true })
  })

  it('migrates a v2 file: still readable, rewritten as v3, original kept in a 0600 backup', async () => {
    const original = legacyV2()
    writeFileSync(file, original, { mode: 0o600 })

    expect((await open().get(ID))?.value).toBe('synthetic-secret-value')

    const migrated = readFileSync(file)
    expect(migrated.subarray(0, 8).equals(CREDENTIALS_FILE_MAGIC)).toBe(true)
    const bak = `${file}.legacy-craft-v2.bak`
    expect(readFileSync(bak).equals(original)).toBe(true)
    expect(mode(bak)).toBe(0o600)
    expect(mode(file)).toBe(0o600)
    // A fresh backend reads the migrated file back, and no temp file is left behind.
    expect((await open().get(ID))?.value).toBe('synthetic-secret-value')
    expect(readdirSync(dir).sort()).toEqual(['credentials.enc', 'credentials.enc.legacy-craft-v2.bak'])
  })

  it('migrates a v1 file (hostname-based key)', async () => {
    const original = legacyV1()
    writeFileSync(file, original, { mode: 0o600 })

    expect((await open().get(ID))?.value).toBe('synthetic-secret-value')

    expect(readFileSync(file).subarray(0, 8).equals(CREDENTIALS_FILE_MAGIC)).toBe(true)
    expect(readFileSync(`${file}.legacy-craft-v1.bak`).equals(original)).toBe(true)
    expect(mode(`${file}.legacy-craft-v1.bak`)).toBe(0o600)
    expect((await open().get(ID))?.value).toBe('synthetic-secret-value')
  })

  it('second start on a migrated file is a no-op', async () => {
    writeFileSync(file, legacyV2(), { mode: 0o600 })
    await open().get(ID)
    const bytes = readFileSync(file)
    const mtime = statSync(file).mtimeMs
    const bakMtime = statSync(`${file}.legacy-craft-v2.bak`).mtimeMs

    await Bun.sleep(20)
    expect((await open().get(ID))?.value).toBe('synthetic-secret-value')

    expect(readFileSync(file).equals(bytes)).toBe(true)
    expect(statSync(file).mtimeMs).toBe(mtime)
    expect(statSync(`${file}.legacy-craft-v2.bak`).mtimeMs).toBe(bakMtime)
    expect(readdirSync(dir)).toHaveLength(2)
  })

  it('never overwrites an existing backup', async () => {
    writeFileSync(`${file}.legacy-craft-v2.bak`, 'older backup', { mode: 0o600 })
    writeFileSync(file, legacyV2(), { mode: 0o600 })

    expect((await open().get(ID))?.value).toBe('synthetic-secret-value')

    expect(readFileSync(`${file}.legacy-craft-v2.bak`, 'utf8')).toBe('older backup')
    expect(readFileSync(file).subarray(0, 8).equals(CREDENTIALS_FILE_MAGIC)).toBe(true)
  })

  it('writes new credentials in the v3 format and keeps the old ones', async () => {
    writeFileSync(file, legacyV2(), { mode: 0o600 })
    const backend = open()
    await backend.set({ type: 'llm_api_key', connectionSlug: 'other' }, { value: 'second' })

    const reopened = open()
    expect((await reopened.get(ID))?.value).toBe('synthetic-secret-value')
    expect((await reopened.get({ type: 'llm_api_key', connectionSlug: 'other' }))?.value).toBe('second')
    expect(readFileSync(file).subarray(0, 8).equals(CREDENTIALS_FILE_MAGIC)).toBe(true)
  })

  it('a corrupt legacy-magic file is neither migrated nor backed up (it is deleted, as before)', async () => {
    const corrupt = Buffer.concat([LEGACY_CREDENTIALS_FILE_MAGIC, randomBytes(200)])
    writeFileSync(file, corrupt, { mode: 0o600 })

    expect(await open().get(ID)).toBeNull()

    expect(existsSync(file)).toBe(false)
    expect(readdirSync(dir)).toEqual([])
  })

  it('a legacy file from another machine is treated as corrupt, not migrated', async () => {
    writeFileSync(file, buildFile(LEGACY_CREDENTIALS_FILE_MAGIC, (s) => deriveCredentialKeyV2('other-machine', s)), { mode: 0o600 })

    expect(await open().get(ID)).toBeNull()
    expect(readdirSync(dir)).toEqual([])
  })

  it('a v3 file that fails to decrypt is deleted without a backup', async () => {
    writeFileSync(file, buildFile(CREDENTIALS_FILE_MAGIC, (s) => deriveCredentialKeyV3('other-machine', s)), { mode: 0o600 })

    expect(await open().get(ID)).toBeNull()
    expect(readdirSync(dir)).toEqual([])
  })

  it.skipIf(isRoot)('still returns the credentials when the migration cannot write, and retries next start', async () => {
    const original = legacyV2()
    writeFileSync(file, original, { mode: 0o600 })
    chmodSync(dir, 0o500) // read-only directory: no backup, no temp file, no rename
    const warn = spyOn(console, 'warn').mockImplementation(() => {})

    expect((await open().get(ID))?.value).toBe('synthetic-secret-value')

    expect(warn).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(warn.mock.calls)).not.toContain('synthetic-secret-value')
    warn.mockRestore()
    expect(readFileSync(file).equals(original)).toBe(true) // untouched
    expect(readdirSync(dir)).toEqual(['credentials.enc'])

    chmodSync(dir, 0o700)
    expect((await open().get(ID))?.value).toBe('synthetic-secret-value')
    expect(readFileSync(file).subarray(0, 8).equals(CREDENTIALS_FILE_MAGIC)).toBe(true)
    expect(readFileSync(`${file}.legacy-craft-v2.bak`).equals(original)).toBe(true)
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
      expect(proc.stdout.toString().trim()).toBe('synthetic-secret-value')
      expect(readdirSync(configDir).sort()).toEqual(['credentials.enc', 'credentials.enc.legacy-craft-v2.bak'])
      expect(readFileSync(join(configDir, 'credentials.enc')).subarray(0, 8).equals(CREDENTIALS_FILE_MAGIC)).toBe(true)
    } finally {
      rmSync(configDir, { recursive: true, force: true })
    }
  })
})
