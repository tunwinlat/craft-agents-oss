/**
 * Electron wiring for the Linux AppImage sandbox preflight (#89). The decision logic and its tests are
 * in linux-sandbox.ts; this file only connects it to Electron, the file system and the log.
 */
import { app, dialog } from 'electron'
import { spawnSync } from 'child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import {
  MARKER_FILE,
  applyDecision,
  evaluateSandbox,
  gatherHostFacts,
  type DialogChoice,
  type PreflightDeps,
  type UsernsProbe,
} from './linux-sandbox'
import { mainLog } from './logger'

function readFileOrNull(path: string): string | null {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

/** `unshare -Ur true`, the probe electron-builder's AppRun uses to decide on `--no-sandbox`. */
function probeUnshare(): UsernsProbe {
  const r = spawnSync('unshare', ['-Ur', 'true'], { stdio: 'ignore', timeout: 3000 })
  if (r.error) return 'unknown' // no `unshare` binary, or it timed out
  return r.status === 0 ? 'ok' : 'fail'
}

/**
 * Returns true when startup may continue. Call it first in the `whenReady` handler, before any window
 * exists. On Linux AppImage only; everywhere else it returns true immediately.
 */
export function runLinuxSandboxPreflight(): boolean {
  // Packaged Linux builds only: dev and source runs are never asked. No `APPIMAGE` test: an extracted
  // AppImage run through its AppRun (the libfuse2 workaround) has none but gets the same injected flag.
  if (process.platform !== 'linux' || !app.isPackaged) return true

  const userDataDir = app.getPath('userData')
  const facts = gatherHostFacts({
    platform: process.platform,
    isPackaged: app.isPackaged,
    hasNoSandboxSwitch: app.commandLine.hasSwitch('no-sandbox'),
    env: process.env,
    readFile: readFileOrNull,
    exists: existsSync,
    probeUnshare,
    userDataDir,
  })
  const decision = evaluateSandbox(facts)

  const deps: PreflightDeps = {
    showDialog: (c): DialogChoice => {
      const answer = dialog.showMessageBoxSync({
        type: 'warning',
        title: c.title,
        message: c.message,
        detail: c.detail,
        buttons: c.buttons,
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      })
      return answer === 1 ? 'this-time' : answer === 2 ? 'always' : 'quit'
    },
    writeMarker: () => {
      try {
        mkdirSync(userDataDir, { recursive: true })
        const path = join(userDataDir, MARKER_FILE)
        writeFileSync(path, 'Muskeg Hub starts without the Chromium sandbox on hosts that block it. Delete this file to be asked again.\n')
        mainLog.info(`Saved the "always continue without the sandbox" choice at ${path}`)
      } catch (err) {
        mainLog.warn('Could not save the "always continue without the sandbox" choice:', err)
      }
    },
    exit: (code) => app.exit(code),
    log: { info: (m) => mainLog.info(m), warn: (m) => mainLog.warn(m) },
    stderr: (m) => process.stderr.write(m),
  }

  const outcome = applyDecision(decision, facts.env, deps)
  return outcome === 'proceed' || outcome === 'proceed-unsandboxed'
}
