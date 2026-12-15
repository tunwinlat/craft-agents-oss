import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { pathToFileURL } from 'url'

const STORAGE_MODULE_PATH = pathToFileURL(join(import.meta.dir, '..', 'storage.ts')).href

describe('automatic update checks preference (config.json autoUpdateChecks)', () => {
  it('defaults to on, persists off and on, and only an explicit false turns it off', () => {
    const configDir = mkdtempSync(join(tmpdir(), 'craft-agent-config-autoupdate-'))
    try {
      // One subprocess (storage resolves CONFIG_DIR at import).
      const run = Bun.spawnSync([
        process.execPath,
        '--eval',
        `import { writeFileSync, readFileSync } from 'fs'
         import { getAutoUpdateChecksEnabled, setAutoUpdateChecksEnabled } from '${STORAGE_MODULE_PATH}'
         const file = ${JSON.stringify(join(configDir, 'config.json'))}
         const write = (extra) => writeFileSync(file, JSON.stringify({ workspaces: [], activeWorkspaceId: null, activeSessionId: null, ...extra }))
         write({})
         console.log(String(getAutoUpdateChecksEnabled()))
         setAutoUpdateChecksEnabled(false)
         console.log(String(getAutoUpdateChecksEnabled()), String(JSON.parse(readFileSync(file, 'utf8')).autoUpdateChecks))
         setAutoUpdateChecksEnabled(true)
         console.log(String(getAutoUpdateChecksEnabled()))
         write({ autoUpdateChecks: 'no' })
         console.log(String(getAutoUpdateChecksEnabled()))`,
      ], {
        env: { ...process.env, CRAFT_CONFIG_DIR: configDir },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      if (run.exitCode !== 0) {
        throw new Error(`subprocess failed (exit ${run.exitCode})\nstderr:\n${run.stderr.toString()}`)
      }
      expect(run.stdout.toString().trim().split('\n')).toEqual(['true', 'false false', 'true', 'true'])
    } finally {
      rmSync(configDir, { recursive: true, force: true })
    }
  })

  it('refuses to save when there is no config.json yet, and creates no file', () => {
    const configDir = mkdtempSync(join(tmpdir(), 'craft-agent-config-autoupdate-none-'))
    try {
      const run = Bun.spawnSync([
        process.execPath,
        '--eval',
        `import { existsSync } from 'fs'
         import { getAutoUpdateChecksEnabled, setAutoUpdateChecksEnabled } from '${STORAGE_MODULE_PATH}'
         let threw = false
         try { setAutoUpdateChecksEnabled(false) } catch { threw = true }
         console.log(String(threw), String(existsSync(${JSON.stringify(join(configDir, 'config.json'))})), String(getAutoUpdateChecksEnabled()))`,
      ], {
        env: { ...process.env, CRAFT_CONFIG_DIR: configDir },
        stdout: 'pipe',
        stderr: 'pipe',
      })
      if (run.exitCode !== 0) {
        throw new Error(`subprocess failed (exit ${run.exitCode})\nstderr:\n${run.stderr.toString()}`)
      }
      expect(run.stdout.toString().trim()).toBe('true false true')
    } finally {
      rmSync(configDir, { recursive: true, force: true })
    }
  })
})
