/**
 * Known-answer test for credentials.enc.
 *
 * The file format and key derivation literals (`CRAFT01\0`, `craft-agent-v2`, `craft-agent-v1`)
 * are baked into every existing user's credentials file. Changing any of them makes the file
 * undecryptable, and SecureStorageBackend deletes a file it cannot decrypt. The fixture was
 * generated independently from the documented format with synthetic inputs; if this test fails,
 * revert the change instead of regenerating the fixture.
 */
import { describe, expect, it } from 'bun:test'
import { createDecipheriv } from 'node:crypto'
import fixture from './fixtures/credentials-enc-known-answer.json'
import {
  CREDENTIALS_FILE_MAGIC,
  deriveCredentialKeyV1,
  deriveCredentialKeyV2,
} from '../backends/secure-storage.ts'

const HEADER_SIZE = 64
const SALT_OFFSET = 12
const SALT_SIZE = 32
const IV_SIZE = 12
const AUTH_TAG_SIZE = 16

function decrypt(fileData: Buffer, key: Buffer): string {
  const payload = fileData.subarray(HEADER_SIZE)
  const decipher = createDecipheriv('aes-256-gcm', key, payload.subarray(0, IV_SIZE))
  decipher.setAuthTag(payload.subarray(IV_SIZE, IV_SIZE + AUTH_TAG_SIZE))
  return Buffer.concat([decipher.update(payload.subarray(IV_SIZE + AUTH_TAG_SIZE)), decipher.final()]).toString('utf8')
}

function saltOf(fileData: Buffer): Buffer {
  return fileData.subarray(SALT_OFFSET, SALT_OFFSET + SALT_SIZE)
}

describe('credentials.enc known answer', () => {
  const v2File = Buffer.from(fixture.v2.fileBase64, 'base64')
  const v1File = Buffer.from(fixture.v1.fileBase64, 'base64')

  it('keeps the CRAFT01\\0 magic', () => {
    expect(CREDENTIALS_FILE_MAGIC.equals(Buffer.from('CRAFT01\0'))).toBe(true)
    expect(v2File.subarray(0, 8).equals(CREDENTIALS_FILE_MAGIC)).toBe(true)
  })

  it('decrypts a v2 file with the craft-agent-v2 derivation', () => {
    const key = deriveCredentialKeyV2(fixture.v2.machineId, saltOf(v2File))
    expect(decrypt(v2File, key)).toBe(fixture.plaintext)
  })

  it('decrypts a v1 (legacy) file with the craft-agent-v1 derivation', () => {
    const key = deriveCredentialKeyV1(fixture.v1.hostname, fixture.v1.username, fixture.v1.homedir, saltOf(v1File))
    expect(decrypt(v1File, key)).toBe(fixture.plaintext)
  })

  it('does not decrypt with a different machine id', () => {
    const key = deriveCredentialKeyV2('another-synthetic-machine', saltOf(v2File))
    expect(() => decrypt(v2File, key)).toThrow()
  })
})
