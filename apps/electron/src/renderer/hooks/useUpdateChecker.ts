/**
 * Update Checker Hook
 *
 * Manages auto-update state for the Electron app.
 * - Listens for UpdateInfo broadcasts from the main process (pushed on every transition)
 * - Tracks download progress
 * - Provides methods to check for updates and install
 * - Shows a toast when an update is ready (once per version per renderer session)
 * - Persistent dismissal ("skip this version") across app restarts, per version
 *
 * The state → UI mapping lives in ./update-status.ts so it can be unit-tested.
 */

import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import type { UpdateInfo } from '../../shared/types'
import { getUpdateStatus, isConfirmedUpToDate, type UpdateStatus } from './update-status'

interface UseUpdateCheckerResult {
  /** Current update info */
  updateInfo: UpdateInfo | null
  /** Normalized status for rendering (see update-status.ts) */
  status: UpdateStatus
  /** Whether the running build can update itself (false in dev, web, macOS, non-AppImage Linux…) */
  updatesSupported: boolean
  /** Whether an update is available */
  updateAvailable: boolean
  /** Whether a check is running (manual or scheduled) */
  isChecking: boolean
  /** Whether update is currently downloading */
  isDownloading: boolean
  /** Whether update is ready to install */
  isReadyToInstall: boolean
  /** Download progress (0-100) */
  downloadProgress: number
  /** Check for updates manually. Concurrent calls share one request. */
  checkForUpdates: () => Promise<void>
  /** Install the downloaded update and restart */
  installUpdate: () => Promise<void>
  /** Turn automatic (launch + periodic) checks on or off. Applies at once; reverts on failure. */
  setAutoCheck: (enabled: boolean) => Promise<void>
}

// Toast ID for update notification (allows dismiss/update)
const UPDATE_TOAST_ID = 'update-available'

// Shared across hook instances (App shell + Settings page) so the "ready" toast is
// shown once per version per renderer session, not once per mounted consumer.
let shownToastVersion: string | null = null

export function useUpdateChecker(): UseUpdateCheckerResult {
  const { t } = useTranslation()
  const isWeb = window.electronAPI.getRuntimeEnvironment() === 'web'
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null)
  const [checkInFlight, setCheckInFlight] = useState(false)
  // Bumped on every pushed UpdateInfo so a slower request/response can't overwrite newer state.
  const eventSeqRef = useRef(0)
  const checkPromiseRef = useRef<Promise<void> | null>(null)
  // Latest setAutoCheck request; an older response or failure never overrides a newer click.
  const autoCheckSeqRef = useRef(0)
  const installingRef = useRef(false)

  // Install the update
  const installUpdate = useCallback(async () => {
    if (installingRef.current) return
    installingRef.current = true
    try {
      // Dismiss the update toast first
      toast.dismiss(UPDATE_TOAST_ID)
      toast.info(t('toast.installingUpdate'), {
        description: t('toast.appWillRestart'),
        duration: 5000,
      })
      await window.electronAPI.installUpdate()
    } catch (error) {
      console.error('[useUpdateChecker] Install failed:', error)
      toast.error(t('toast.failedToInstallUpdate'), {
        description: error instanceof Error ? error.message : t('toast.unknownError'),
      })
    } finally {
      installingRef.current = false
    }
  }, [t])

  // Show toast notification when update is ready
  const showUpdateToast = useCallback((version: string) => {
    // Don't show if already shown for this version in this session
    if (shownToastVersion === version) return
    shownToastVersion = version

    toast.info(t('toast.updateReady', { version }), {
      id: UPDATE_TOAST_ID,
      description: t('toast.restartToApply'),
      duration: 10000, // 10 seconds, then auto-dismiss
      action: {
        label: t('toast.restart'),
        onClick: () => { void installUpdate() },
      },
      onDismiss: () => {
        // Persist dismissal so we don't show again after app restart
        void window.electronAPI.dismissUpdate(version)
      },
    })
  }, [t, installUpdate])

  // Load initial state and subscribe to pushes
  useEffect(() => {
    let disposed = false

    const notifyIfReady = async (info: UpdateInfo) => {
      if (info.updatesSupported === false) return
      if (!info.available || !info.latestVersion) return
      if (info.downloadState !== 'ready') return

      try {
        // Check if this version was dismissed
        const dismissedVersion = await window.electronAPI.getDismissedUpdateVersion()
        if (disposed || dismissedVersion === info.latestVersion) return
      } catch {
        // Unknown dismissal state: still notify; the toast is not intrusive.
      }
      showUpdateToast(info.latestVersion)
    }

    const applyPushed = (info: UpdateInfo) => {
      if (disposed) return
      eventSeqRef.current += 1
      setUpdateInfo(info)
      void notifyIfReady(info)
    }

    // Get initial update info (ignored if a push already arrived)
    const seqAtStart = eventSeqRef.current
    window.electronAPI.getUpdateInfo().then((info) => {
      if (disposed || eventSeqRef.current !== seqAtStart) return
      setUpdateInfo(info)
      void notifyIfReady(info)
    }).catch((error) => {
      console.warn('[useUpdateChecker] getUpdateInfo failed:', error)
    })

    // Subscribe to update state changes (full UpdateInfo on every transition)
    const cleanupAvailable = window.electronAPI.onUpdateAvailable(applyPushed)

    // Subscribe to download progress updates
    const cleanupProgress = window.electronAPI.onUpdateDownloadProgress((progress) => {
      if (disposed) return
      setUpdateInfo((prev) => prev ? { ...prev, downloadProgress: progress } : prev)
    })

    return () => {
      disposed = true
      cleanupAvailable()
      cleanupProgress()
    }
  }, [showUpdateToast])

  // Check for updates manually
  const checkForUpdates = useCallback((): Promise<void> => {
    if (checkPromiseRef.current) return checkPromiseRef.current

    const run = async () => {
      setCheckInFlight(true)
      const seqAtStart = eventSeqRef.current
      try {
        const info = await window.electronAPI.checkForUpdates()
        // Pushed events are authoritative; only apply the response if none arrived meanwhile.
        if (eventSeqRef.current === seqAtStart) setUpdateInfo(info)

        if (info.updatesSupported === false) return
        if (isConfirmedUpToDate(info)) {
          toast.success(t('toast.upToDate'), {
            description: t('toast.versionIsLatest', { version: info.currentVersion }),
            duration: 3000,
          })
        } else if (info.downloadState === 'ready' && info.latestVersion) {
          // User explicitly checked: show the ready toast again even if seen this session
          shownToastVersion = null
          showUpdateToast(info.latestVersion)
        }
      } catch (error) {
        console.error('[useUpdateChecker] Check failed:', error)
        toast.error(t('toast.failedToCheckUpdates'), {
          description: error instanceof Error ? error.message : t('toast.unknownError'),
        })
      } finally {
        setCheckInFlight(false)
        checkPromiseRef.current = null
      }
    }

    checkPromiseRef.current = run()
    return checkPromiseRef.current
  }, [t, showUpdateToast])

  const setAutoCheck = useCallback(async (enabled: boolean): Promise<void> => {
    const seq = ++autoCheckSeqRef.current
    let previous: boolean | undefined
    setUpdateInfo((prev) => {
      previous = prev?.autoCheckEnabled
      return prev ? { ...prev, autoCheckEnabled: enabled } : prev
    })
    try {
      const info = await window.electronAPI.setAutoUpdateCheck(enabled)
      if (seq !== autoCheckSeqRef.current) return
      // The main process also broadcasts this state; keep the newest copy.
      setUpdateInfo((prev) => prev ? { ...prev, autoCheckEnabled: info.autoCheckEnabled ?? enabled } : info)
    } catch (error) {
      console.error('[useUpdateChecker] setAutoUpdateCheck failed:', error)
      if (seq !== autoCheckSeqRef.current) return
      setUpdateInfo((prev) => prev ? { ...prev, autoCheckEnabled: previous } : prev)
      toast.error(t('toast.failedToSaveSetting', { setting: t('settings.about.autoCheck') }), {
        description: error instanceof Error ? error.message : t('toast.unknownError'),
      })
    }
  }, [t])

  const status = useMemo(
    () => getUpdateStatus(updateInfo, { checkInFlight, isWeb }),
    [updateInfo, checkInFlight, isWeb],
  )

  return {
    updateInfo,
    status,
    updatesSupported: status.kind !== 'unsupported',
    updateAvailable: updateInfo?.available ?? false,
    isChecking: status.kind === 'checking',
    isDownloading: status.kind === 'downloading',
    isReadyToInstall: status.kind === 'ready',
    downloadProgress: updateInfo?.downloadProgress ?? 0,
    checkForUpdates,
    installUpdate,
    setAutoCheck,
  }
}
