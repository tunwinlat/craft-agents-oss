import type { ComponentEntry } from './types'
import { SettingsCard, SettingsSection } from '@/components/settings'
import { AboutAutoCheckToggle, AboutUpdatesRow } from '@/pages/settings/AboutUpdatesRow'
import { getUpdateStatus } from '@/hooks/update-status'
import type { useUpdateChecker } from '@/hooks/useUpdateChecker'
import type { UpdateInfo } from '../../../shared/types'
import { mockUpdateInfo } from '../mock-utils'

// ============================================================================
// Settings → About → Updates row, one row per updater state.
// Mock-only: the UpdateInfo values are fixtures, nothing talks to the updater.
// ============================================================================

const STATES: Array<{ label: string; info: UpdateInfo }> = [
  { label: 'Checking', info: mockUpdateInfo({ checking: true }) },
  { label: 'Up to date', info: mockUpdateInfo() },
  { label: 'Not checked yet', info: mockUpdateInfo({ lastCheckedAt: undefined }) },
  { label: 'Automatic checks off', info: mockUpdateInfo({ lastCheckedAt: undefined, autoCheckEnabled: false }) },
  { label: 'Available', info: mockUpdateInfo({ available: true, latestVersion: '1.0.2' }) },
  { label: 'Downloading', info: mockUpdateInfo({ available: true, latestVersion: '1.0.2', downloadState: 'downloading', downloadProgress: 42 }) },
  { label: 'Ready', info: mockUpdateInfo({ available: true, latestVersion: '1.0.2', downloadState: 'ready', downloadProgress: 100 }) },
  { label: 'Installing', info: mockUpdateInfo({ available: true, latestVersion: '1.0.2', downloadState: 'installing', downloadProgress: 100 }) },
  { label: 'Error', info: mockUpdateInfo({ downloadState: 'error', error: 'Could not reach github.com. Check your connection.' }) },
  { label: 'Unsupported: dev', info: mockUpdateInfo({ updatesSupported: false, unsupportedReason: 'dev' }) },
  { label: 'Unsupported: not-appimage', info: mockUpdateInfo({ updatesSupported: false, unsupportedReason: 'not-appimage' }) },
  { label: 'Unsupported: platform', info: mockUpdateInfo({ updatesSupported: false, unsupportedReason: 'platform' }) },
  { label: 'Unsupported: disabled', info: mockUpdateInfo({ updatesSupported: false, unsupportedReason: 'disabled', disabledByEnv: 'MUSKEG_DISABLE_UPDATES' }) },
  { label: 'Unsupported: web', info: mockUpdateInfo({ updatesSupported: false, unsupportedReason: 'web' }) },
]

function fakeChecker(info: UpdateInfo): ReturnType<typeof useUpdateChecker> {
  const status = getUpdateStatus(info)
  return {
    updateInfo: info,
    status,
    updatesSupported: status.kind !== 'unsupported',
    updateAvailable: info.available,
    isChecking: status.kind === 'checking',
    isDownloading: status.kind === 'downloading',
    isReadyToInstall: status.kind === 'ready',
    downloadProgress: info.downloadProgress,
    checkForUpdates: async () => { console.log('[Playground] checkForUpdates') },
    installUpdate: async () => { console.log('[Playground] installUpdate') },
    setAutoCheck: async (enabled) => { console.log('[Playground] setAutoCheck', enabled) },
  }
}

function UpdateStatusGallery() {
  return (
    <div className="w-full max-w-3xl space-y-6 p-6">
      {STATES.map(({ label, info }) => (
        <SettingsSection key={label} title={label}>
          <SettingsCard>
            <AboutUpdatesRow updateChecker={fakeChecker(info)} />
            <AboutAutoCheckToggle updateChecker={fakeChecker(info)} />
          </SettingsCard>
        </SettingsSection>
      ))}
    </div>
  )
}

export const updateStatusComponents: ComponentEntry[] = [
  {
    id: 'about-updates-row',
    name: 'About: Updates Row',
    category: 'Settings',
    description: 'Settings → App → About updater row and automatic-checks switch in every state (mock UpdateInfo fixtures)',
    component: UpdateStatusGallery,
    props: [],
    layout: 'top',
  },
]
