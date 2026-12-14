import { describe, expect, it, mock } from 'bun:test'

// Isolated: replaces electron, electron-updater and the logger for this file only.
// Auto-update is off in this fork: an update check must never reach electron-updater
// (which would request a feed from the network) and must not report an error.
const checkForUpdatesSpy = mock(async () => {
  throw new Error('electron-updater must not be called while auto-update is disabled')
})

mock.module('electron', () => ({
  app: { getName: () => 'Muskeg Hub', getPath: () => '/tmp' },
  BrowserWindow: { getAllWindows: () => [] },
}))
mock.module('electron-updater', () => ({
  autoUpdater: {
    autoDownload: true,
    autoInstallOnAppQuit: true,
    logger: null,
    on: () => {},
    checkForUpdates: checkForUpdatesSpy,
    quitAndInstall: () => {},
  },
}))
const noopLog = { info: () => {}, warn: () => {}, error: () => {} }
mock.module('../logger', () => ({ mainLog: noopLog, autoUpdateLog: noopLog }))
mock.module('@craft-agent/shared/version', () => ({ getAppVersion: () => '1.2.3' }))
mock.module('@craft-agent/shared/config', () => ({
  getDismissedUpdateVersion: () => null,
  clearDismissedUpdateVersion: () => {},
}))

const autoUpdate = await import('../auto-update')

describe('auto-update (disabled)', () => {
  it('is switched off', () => {
    expect(autoUpdate.UPDATES_ENABLED).toBe(false)
  })

  it('a manual check makes no updater call and reports the idle state, not an error', async () => {
    const info = await autoUpdate.checkForUpdates({ autoDownload: true })
    expect(checkForUpdatesSpy).not.toHaveBeenCalled()
    expect(info).toMatchObject({
      available: false,
      currentVersion: '1.2.3',
      latestVersion: null,
      downloadState: 'idle',
    })
    expect(info.error).toBeUndefined()
  })

  it('the launch check does nothing', async () => {
    expect(await autoUpdate.checkForUpdatesOnLaunch()).toEqual({ action: 'none' })
    expect(checkForUpdatesSpy).not.toHaveBeenCalled()
  })

  it('install refuses because nothing was downloaded', async () => {
    await expect(autoUpdate.installUpdate()).rejects.toThrow('No update ready to install')
  })
})
