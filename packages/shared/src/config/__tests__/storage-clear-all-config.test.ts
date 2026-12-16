/**
 * Logout (`clearAllConfig`) removes credentials.enc and everything that still holds its secrets:
 * migration backups, quarantined unreadable files and stray temp files.
 */
import { describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const STORAGE_MODULE_PATH = pathToFileURL(join(import.meta.dir, '..', 'storage.ts')).href

describe('clearAllConfig', () => {
  it('removes credentials.enc, its backups, quarantined files and temp files, and nothing unrelated', () => {
    const configDir = mkdtempSync(join(tmpdir(), 'clear-all-config-'))
    try {
      const secrets = [
        'credentials.enc',
        'credentials.enc.legacy-craft-v2.bak',
        'credentials.enc.legacy-craft-v1.bak',
        'credentials.enc.legacy-craft-v2.0123abcd.bak',
        'credentials.enc.corrupt-2026-12-16T00-00-00.000Z-abc123',
        'credentials.enc.4242.deadbeef.tmp',
      ]
      for (const name of [...secrets, 'credentials.encrypted-notes.txt', 'keep-me.txt']) {
        writeFileSync(join(configDir, name), 'synthetic', { mode: 0o600 })
      }
      mkdirSync(join(configDir, 'workspaces', 'ws'), { recursive: true })

      const run = Bun.spawnSync(
        [process.execPath, '--eval', `import { clearAllConfig } from '${STORAGE_MODULE_PATH}'; await clearAllConfig();`],
        { env: { ...process.env, CRAFT_CONFIG_DIR: configDir }, stdout: 'pipe', stderr: 'pipe' },
      )
      expect(run.stderr.toString()).toBe('')
      expect(run.exitCode).toBe(0)

      for (const name of secrets) expect(existsSync(join(configDir, name))).toBe(false)
      expect(readdirSync(configDir).sort()).toEqual(['credentials.encrypted-notes.txt', 'keep-me.txt'])
    } finally {
      rmSync(configDir, { recursive: true, force: true })
    }
  })
})
