/**
 * Secure Storage Backend
 *
 * Stores credentials in an encrypted file at ~/.craft-agent/credentials.enc
 * Uses AES-256-GCM for authenticated encryption.
 *
 * Encryption key is derived from OS-native hardware UUID using PBKDF2:
 * - macOS: IOPlatformUUID (tied to logic board, never changes)
 * - Windows: MachineGuid from registry (set at OS install)
 * - Linux: /var/lib/dbus/machine-id (set at OS install)
 *
 * This is more stable than the previous hostname-based derivation, which could
 * change with network/DHCP. Legacy credentials are auto-migrated on first load.
 *
 * Key versions (the label string is part of the PBKDF2 input, so it can never change in place):
 *   v3 (current): magic "MUSKEG1\0", label 'muskeg-hub-v3'. Every write uses this.
 *   v2 (migration-only): magic "CRAFT01\0", label 'craft-agent-v2'.
 *   v1 (migration-only): magic "CRAFT01\0", hostname-based, label 'craft-agent-v1'.
 * A v2/v1 file that decrypts is re-encrypted as v3 on load, after a one-time backup of the original
 * bytes next to it (`credentials.enc.legacy-craft-v2.bak` / `-v1.bak`, mode 0600, never overwritten).
 *
 * File format:
 *   [Header - 64 bytes]
 *   ├── Magic: "MUSKEG1\0" (8 bytes; legacy files: "CRAFT01\0")
 *   ├── Flags: uint32 LE (4 bytes) - reserved for future use
 *   ├── Salt: 32 bytes (PBKDF2 salt)
 *   ├── Reserved: 20 bytes
 *   [Encrypted Payload]
 *   ├── IV: 12 bytes (random per write)
 *   ├── Auth Tag: 16 bytes (GCM authentication)
 *   └── Ciphertext: variable (encrypted JSON)
 */

import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  pbkdf2Sync,
  createHash,
} from 'crypto';
import { execSync } from 'child_process';
import {
  existsSync, readFileSync, mkdirSync, unlinkSync, copyFileSync, chmodSync,
  openSync, writeSync, fsyncSync, closeSync, renameSync,
} from 'fs';
import { hostname, userInfo, homedir } from 'os';
import { join, dirname } from 'path';

import type { CredentialBackend } from './types.ts';
import type { CredentialId, StoredCredential } from '../types.ts';
import { credentialIdToAccount, accountToCredentialId } from '../types.ts';
import { CONFIG_DIR, DEFAULT_CONFIG_DIR_NAME } from '../../config/paths.ts';

// File location
const CREDENTIALS_FILE = join(CONFIG_DIR, 'credentials.enc');

// One-time migration: v0.13.5 always stored credentials in ~/.craft-agent even
// when CRAFT_CONFIG_DIR was set. Copy on first start so credentials survive.
const LEGACY_CREDENTIALS_FILE = join(homedir(), DEFAULT_CONFIG_DIR_NAME, 'credentials.enc');
function migrateCredentialsIfNeeded(): void {
  if (CREDENTIALS_FILE === LEGACY_CREDENTIALS_FILE) return;
  if (existsSync(CREDENTIALS_FILE) || !existsSync(LEGACY_CREDENTIALS_FILE)) return;
  try {
    mkdirSync(dirname(CREDENTIALS_FILE), { recursive: true, mode: 0o700 });
    copyFileSync(LEGACY_CREDENTIALS_FILE, CREDENTIALS_FILE);
    chmodSync(CREDENTIALS_FILE, 0o600);
  } catch {
    // Best-effort: proceed with empty store rather than crashing startup.
  }
}

// File format constants
const MAGIC_BYTES = Buffer.from('MUSKEG1\0');
const LEGACY_MAGIC_BYTES = Buffer.from('CRAFT01\0');
const HEADER_SIZE = 64;
const MAGIC_SIZE = 8;
const FLAGS_SIZE = 4;
const SALT_SIZE = 32;
const IV_SIZE = 12;
const AUTH_TAG_SIZE = 16;
const KEY_SIZE = 32;

// PBKDF2 iterations (balance security vs startup time)
const PBKDF2_ITERATIONS = 100000;

/** Magic bytes of a current (v3) credentials.enc. Never change: pinned by a known-answer test. */
export const CREDENTIALS_FILE_MAGIC: Buffer = MAGIC_BYTES;

/** Magic bytes of a legacy (v2/v1) file. Migration-only: such files are read, never written. */
export const LEGACY_CREDENTIALS_FILE_MAGIC: Buffer = LEGACY_MAGIC_BYTES;

/**
 * v3 key (current): PBKDF2(sha256(machineId || 'muskeg-hub-v3'), salt).
 * The 'muskeg-hub-v3' literal is part of every user's key: changing it makes credentials.enc
 * undecryptable, and an undecryptable file is deleted. Pinned by
 * `__tests__/secure-storage-known-answer.test.ts`.
 */
export function deriveCredentialKeyV3(machineId: string, salt: Buffer): Buffer {
  const stableMachineId = createHash('sha256')
    .update(machineId)
    .update('muskeg-hub-v3')
    .digest();
  return pbkdf2Sync(stableMachineId, salt, PBKDF2_ITERATIONS, KEY_SIZE, 'sha256');
}

/**
 * v2 key (MIGRATION-ONLY, read path for files written before the rename):
 * PBKDF2(sha256(machineId || 'craft-agent-v2'), salt). The literal is part of every existing
 * user's key, so it must not change. Pinned by `__tests__/secure-storage-known-answer.test.ts`.
 */
export function deriveCredentialKeyV2(machineId: string, salt: Buffer): Buffer {
  const stableMachineId = createHash('sha256')
    .update(machineId)
    .update('craft-agent-v2') // Bumped version for new key derivation
    .digest();
  return pbkdf2Sync(stableMachineId, salt, PBKDF2_ITERATIONS, KEY_SIZE, 'sha256');
}

/** v1 key (MIGRATION-ONLY, hostname-based), kept only to migrate old files. Same pinning rule as v2. */
export function deriveCredentialKeyV1(host: string, username: string, home: string, salt: Buffer): Buffer {
  const legacyMachineId = createHash('sha256')
    .update(host)
    .update(username)
    .update(home)
    .update('craft-agent-v1')
    .digest();
  return pbkdf2Sync(legacyMachineId, salt, PBKDF2_ITERATIONS, KEY_SIZE, 'sha256');
}

/**
 * Get stable machine identifier using OS-native hardware UUID.
 * This is far more stable than hostname which can change with network/DHCP.
 * Falls back to username + homedir if hardware UUID unavailable.
 */
export function getStableMachineId(): string {
  try {
    if (process.platform === 'darwin') {
      // macOS: IOPlatformUUID - tied to logic board, never changes
      const output = execSync(
        'ioreg -rd1 -c IOPlatformExpertDevice | grep IOPlatformUUID',
        { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }
      );
      const match = output.match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/);
      if (match?.[1]) return match[1];
    } else if (process.platform === 'win32') {
      // Windows: MachineGuid from registry - set at OS install
      const output = execSync(
        'reg query HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Cryptography /v MachineGuid',
        { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }
      );
      const match = output.match(/MachineGuid\s+REG_SZ\s+(\S+)/);
      if (match?.[1]) return match[1];
    } else {
      // Linux: dbus machine-id - set at OS install
      const machineIdPath = '/var/lib/dbus/machine-id';
      const altPath = '/etc/machine-id';
      if (existsSync(machineIdPath)) {
        return readFileSync(machineIdPath, 'utf-8').trim();
      } else if (existsSync(altPath)) {
        return readFileSync(altPath, 'utf-8').trim();
      }
    }
  } catch {
    // Fall through to fallback
  }

  // Fallback: username + homedir (stable enough for most cases)
  return `${userInfo().username}:${homedir()}`;
}

/** Internal credential store structure */
interface CredentialStore {
  version: 1;
  credentials: Record<string, StoredCredential>;
  metadata: {
    createdAt: number;
    updatedAt: number;
  };
}

/** Overrides for tests; production uses the defaults (config dir file, real machine identity). */
export interface SecureStorageOptions {
  file?: string;
  machineId?: string;
  /** Identity inputs of the v1 (hostname-based) key. */
  v1Identity?: { host: string; username: string; home: string };
}

/** Legacy file whose original bytes still need a one-time backup before it is rewritten as v3. */
interface LegacyOriginal {
  bytes: Buffer;
  version: 'v1' | 'v2';
}

export class SecureStorageBackend implements CredentialBackend {
  readonly name = 'secure-storage';
  readonly priority = 100;

  private cachedStore: CredentialStore | null = null;
  private encryptionKey: Buffer | null = null;
  private salt: Buffer | null = null;
  private legacyOriginal: LegacyOriginal | null = null;
  private readonly file: string;

  constructor(private readonly options: SecureStorageOptions = {}) {
    this.file = options.file ?? CREDENTIALS_FILE;
  }

  async isAvailable(): Promise<boolean> {
    // File backend is always available - we can always write to filesystem
    return true;
  }

  async get(id: CredentialId): Promise<StoredCredential | null> {
    const store = await this.loadStore();
    if (!store) return null;

    const key = credentialIdToAccount(id);
    return store.credentials[key] || null;
  }

  async set(id: CredentialId, credential: StoredCredential): Promise<void> {
    let store = await this.loadStore();

    if (!store) {
      // Initialize new store
      store = {
        version: 1,
        credentials: {},
        metadata: {
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      };
    }

    const key = credentialIdToAccount(id);
    store.credentials[key] = credential;
    store.metadata.updatedAt = Date.now();

    await this.saveStore(store);
  }

  async delete(id: CredentialId): Promise<boolean> {
    return this.deleteSync(id);
  }

  deleteSync(id: CredentialId): boolean {
    const store = this.loadStoreSync();
    if (!store) return false;

    const key = credentialIdToAccount(id);
    if (!(key in store.credentials)) return false;

    delete store.credentials[key];
    store.metadata.updatedAt = Date.now();

    this.saveStoreSync(store);
    return true;
  }

  async list(filter?: Partial<CredentialId>): Promise<CredentialId[]> {
    const store = await this.loadStore();
    if (!store) return [];

    const ids = Object.keys(store.credentials)
      .map(accountToCredentialId)
      .filter((id): id is CredentialId => id !== null);

    if (!filter) return ids;

    return ids.filter((id) => {
      if (filter.type && id.type !== filter.type) return false;
      if (filter.workspaceId && id.workspaceId !== filter.workspaceId) return false;
      if (filter.name && id.name !== filter.name) return false;
      return true;
    });
  }

  // ============================================================
  // Private Methods
  // ============================================================

  private async loadStore(): Promise<CredentialStore | null> {
    return this.loadStoreSync();
  }

  private loadStoreSync(): CredentialStore | null {
    // Return cached store if available
    if (this.cachedStore) return this.cachedStore;

    if (!this.options.file) migrateCredentialsIfNeeded();

    if (!existsSync(this.file)) return null;

    let fileData: Buffer;
    try {
      fileData = readFileSync(this.file);
    } catch {
      return null;
    }

    // Validate minimum size
    if (fileData.length < HEADER_SIZE + IV_SIZE + AUTH_TAG_SIZE) {
      // File is corrupted, delete and return null
      this.handleCorruptedFile();
      return null;
    }

    // Parse header
    // const flags = fileData.readUInt32LE(MAGIC_SIZE); // Reserved for future use
    const magic = fileData.subarray(0, MAGIC_SIZE);
    const salt = fileData.subarray(MAGIC_SIZE + FLAGS_SIZE, MAGIC_SIZE + FLAGS_SIZE + SALT_SIZE);
    const encryptedData = fileData.subarray(HEADER_SIZE);

    // Current format: MUSKEG1 magic, v3 key.
    if (magic.equals(MAGIC_BYTES)) {
      const store = this.tryDecrypt(encryptedData, this.getEncryptionKey(salt));
      if (store) {
        this.salt = salt;
        this.cachedStore = store;
        return store;
      }
    }

    // Legacy format (MIGRATION-ONLY): CRAFT01 magic, v2 key, then v1 key.
    if (magic.equals(LEGACY_MAGIC_BYTES)) {
      const machineId = this.options.machineId ?? getStableMachineId();
      const v1 = this.options.v1Identity ?? { host: hostname(), username: userInfo().username, home: homedir() };
      const attempts: Array<['v2' | 'v1', Buffer]> = [
        ['v2', deriveCredentialKeyV2(machineId, salt)],
        ['v1', deriveCredentialKeyV1(v1.host, v1.username, v1.home, salt)],
      ];
      for (const [version, key] of attempts) {
        const store = this.tryDecrypt(encryptedData, key);
        if (!store) continue;
        this.salt = salt;
        this.cachedStore = store;
        this.legacyOriginal = { bytes: fileData, version };
        this.migrateLegacyFile(store);
        return store;
      }
    }

    // Unknown magic, or no key version decrypts it: file is truly corrupted
    this.handleCorruptedFile();
    return null;
  }

  /**
   * Re-save a legacy file as v3. saveStoreSync backs up the original bytes first. A failure here
   * (read-only dir, disk full) must not lose the credentials we just decrypted: keep them in
   * memory and retry on the next start, because the legacy file is still untouched on disk.
   */
  private migrateLegacyFile(store: CredentialStore): void {
    try {
      this.saveStoreSync(store);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code ?? 'unknown';
      console.warn(`[secure-storage] Could not migrate credentials file to the current format (${code}); will retry on next start`);
    }
  }

  /**
   * One-time backup of a legacy file next to it, e.g. `credentials.enc.legacy-craft-v2.bak`.
   * `wx` makes creation exclusive, so an existing backup is never overwritten.
   */
  private backupLegacyOriginal(): void {
    if (!this.legacyOriginal) return;
    const { bytes, version } = this.legacyOriginal;
    try {
      const fd = openSync(`${this.file}.legacy-craft-${version}.bak`, 'wx', 0o600);
      try {
        writeSync(fd, bytes);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }

  /**
   * Attempt to decrypt data with given key.
   * Returns parsed store on success, null on failure.
   */
  private tryDecrypt(encryptedData: Buffer, key: Buffer): CredentialStore | null {
    try {
      const iv = encryptedData.subarray(0, IV_SIZE);
      const authTag = encryptedData.subarray(IV_SIZE, IV_SIZE + AUTH_TAG_SIZE);
      const ciphertext = encryptedData.subarray(IV_SIZE + AUTH_TAG_SIZE);

      const decipher = createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(authTag);
      const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      return JSON.parse(decrypted.toString('utf8'));
    } catch {
      return null;
    }
  }

  private async saveStore(store: CredentialStore): Promise<void> {
    this.saveStoreSync(store);
  }

  private saveStoreSync(store: CredentialStore): void {
    const dir = dirname(this.file);
    // Ensure directory exists
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }

    // Use existing salt or generate new one
    const salt = this.salt || randomBytes(SALT_SIZE);
    this.salt = salt;

    // Get encryption key
    const key = this.getEncryptionKey(salt);

    // Serialize payload
    const plaintext = Buffer.from(JSON.stringify(store), 'utf8');

    // Generate new IV for each write (critical for GCM security)
    const iv = randomBytes(IV_SIZE);

    // Encrypt
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const authTag = cipher.getAuthTag();

    // Build header
    const header = Buffer.alloc(HEADER_SIZE);
    MAGIC_BYTES.copy(header, 0);
    header.writeUInt32LE(0, MAGIC_SIZE); // Flags (reserved)
    salt.copy(header, MAGIC_SIZE + FLAGS_SIZE);

    // Combine all parts
    const fileData = Buffer.concat([header, iv, authTag, ciphertext]);

    // Never replace a legacy file without a backup of its original bytes.
    this.backupLegacyOriginal();

    // Atomic write: temp file in the same dir (owner read/write only) + fsync + rename, so a crash
    // or a concurrent reader sees either the old file or the new one, never a torn file.
    const tmp = `${this.file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    try {
      const fd = openSync(tmp, 'wx', 0o600);
      try {
        writeSync(fd, fileData);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, this.file);
    } catch (err) {
      try { unlinkSync(tmp); } catch { /* temp file may not exist */ }
      throw err;
    }
    this.legacyOriginal = null;
    this.cachedStore = store;
  }

  private getEncryptionKey(salt: Buffer): Buffer {
    if (this.encryptionKey) return this.encryptionKey;

    // v3 key from the hardware UUID, far more stable than a hostname that can change with DHCP
    this.encryptionKey = deriveCredentialKeyV3(this.options.machineId ?? getStableMachineId(), salt);

    return this.encryptionKey;
  }

  private handleCorruptedFile(): void {
    // Delete corrupted file - user will need to re-enter credentials
    try {
      if (existsSync(this.file)) {
        unlinkSync(this.file);
      }
    } catch {
      // Ignore deletion errors
    }
    this.cachedStore = null;
    this.encryptionKey = null;
    this.salt = null;
    this.legacyOriginal = null;
  }

  /** Clear cached data (for testing or forced refresh) */
  clearCache(): void {
    this.cachedStore = null;
    this.encryptionKey = null;
    this.salt = null;
    this.legacyOriginal = null;
  }
}
