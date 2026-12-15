/**
 * Update status: pure mapping from the main-process UpdateInfo to what the
 * renderer shows (status line, action button, progress bar).
 *
 * Kept free of React and i18next so the state → UI table can be unit-tested.
 * The view returns i18n keys plus params; callers translate them.
 */

import type { UpdateInfo } from '../../shared/types'

export type UpdateUnsupportedReason = NonNullable<UpdateInfo['unsupportedReason']>

/** Normalized updater state, in display priority order. */
export type UpdateStatus =
  | { kind: 'loading' }
  | { kind: 'unsupported'; reason: UpdateUnsupportedReason | 'unknown' }
  | { kind: 'installing'; version: string }
  | { kind: 'ready'; version: string }
  | { kind: 'downloading'; version: string; percent: number }
  | { kind: 'checking' }
  | { kind: 'error'; message: string | null }
  | { kind: 'available'; version: string }
  | { kind: 'upToDate'; lastCheckedAt: number }
  | { kind: 'notChecked' }

export interface GetUpdateStatusOptions {
  /** A manual check started by this window is still in flight. */
  checkInFlight?: boolean
  /** Running in the web UI rather than Electron. */
  isWeb?: boolean
}

const KNOWN_REASONS: ReadonlySet<string> = new Set<UpdateUnsupportedReason>([
  'dev', 'platform', 'not-appimage', 'no-feed', 'disabled', 'web',
])

/** Longest error text shown inline; the backend promises short messages, this is a guard. */
export const MAX_ERROR_LENGTH = 160

export function clampPercent(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0
  return Math.min(100, Math.max(0, Math.round(value)))
}

function shortError(error: string | undefined): string | null {
  const text = error?.replace(/\s+/g, ' ').trim()
  if (!text) return null
  return text.length > MAX_ERROR_LENGTH ? `${text.slice(0, MAX_ERROR_LENGTH - 1)}…` : text
}

export function getUpdateStatus(info: UpdateInfo | null, opts: GetUpdateStatusOptions = {}): UpdateStatus {
  if (!info) return opts.isWeb ? { kind: 'unsupported', reason: 'web' } : { kind: 'loading' }

  // Absent updatesSupported means "supported" (older main processes don't send it),
  // except in the web UI, which can never update itself.
  const supported = info.updatesSupported ?? !opts.isWeb
  if (!supported) {
    const reason = info.unsupportedReason
    if (reason && KNOWN_REASONS.has(reason)) return { kind: 'unsupported', reason }
    return { kind: 'unsupported', reason: opts.isWeb ? 'web' : 'unknown' }
  }

  const version = info.latestVersion ?? ''
  switch (info.downloadState) {
    case 'installing':
      return { kind: 'installing', version }
    case 'ready':
      return { kind: 'ready', version }
    case 'downloading':
      return { kind: 'downloading', version, percent: clampPercent(info.downloadProgress) }
  }

  // A new check (manual or scheduled) supersedes a previous error.
  if (info.checking || opts.checkInFlight) return { kind: 'checking' }
  if (info.downloadState === 'error') return { kind: 'error', message: shortError(info.error) }
  if (info.available && info.latestVersion) return { kind: 'available', version: info.latestVersion }
  if (typeof info.lastCheckedAt === 'number') return { kind: 'upToDate', lastCheckedAt: info.lastCheckedAt }
  return { kind: 'notChecked' }
}

/** The single button shown next to the status, if any. */
export type UpdateAction = 'check' | 'retry' | 'install' | null

export interface UpdateStatusView {
  /** i18n key and params for the status line. */
  messageKey: string
  messageParams?: Record<string, string | number>
  action: UpdateAction
  /** Show a spinner and keep the action disabled. */
  busy: boolean
  /** 0–100 while downloading, otherwise null. */
  progress: number | null
  tone: 'neutral' | 'error'
  /** Offer a link to the GitHub Releases page (builds that must update by hand). */
  showReleasesLink: boolean
}

const UNSUPPORTED_KEYS: Record<UpdateUnsupportedReason | 'unknown', string> = {
  dev: 'settings.about.unsupported.dev',
  'not-appimage': 'settings.about.unsupported.notAppImage',
  platform: 'settings.about.unsupported.platform',
  'no-feed': 'settings.about.unsupported.generic',
  unknown: 'settings.about.unsupported.generic',
  disabled: 'settings.about.unsupported.disabled',
  web: 'settings.about.unsupported.web',
}

export interface GetUpdateStatusViewOptions {
  /** Formats an epoch-ms timestamp as relative time ("5 minutes ago"). */
  formatRelativeTime: (epochMs: number) => string
}

const BASE: Omit<UpdateStatusView, 'messageKey'> = {
  action: null,
  busy: false,
  progress: null,
  tone: 'neutral',
  showReleasesLink: false,
}

export function getUpdateStatusView(status: UpdateStatus, opts: GetUpdateStatusViewOptions): UpdateStatusView {
  switch (status.kind) {
    case 'loading':
      return { ...BASE, messageKey: 'common.loading' }
    case 'unsupported':
      return {
        ...BASE,
        messageKey: UNSUPPORTED_KEYS[status.reason],
        showReleasesLink: status.reason === 'platform' || status.reason === 'not-appimage',
      }
    case 'installing':
      return { ...BASE, messageKey: 'settings.about.status.installing', busy: true }
    case 'ready':
      return { ...BASE, messageKey: 'settings.about.status.ready', messageParams: { version: status.version }, action: 'install' }
    case 'downloading':
      return { ...BASE, messageKey: 'settings.about.status.downloading', messageParams: { version: status.version }, progress: status.percent }
    case 'checking':
      return { ...BASE, messageKey: 'settings.about.status.checking', action: 'check', busy: true }
    case 'error':
      return status.message
        ? { ...BASE, messageKey: 'settings.about.status.error', messageParams: { message: status.message }, action: 'retry', tone: 'error' }
        : { ...BASE, messageKey: 'settings.about.status.errorGeneric', action: 'retry', tone: 'error' }
    case 'available':
      return { ...BASE, messageKey: 'settings.about.status.available', messageParams: { version: status.version }, action: 'check' }
    case 'upToDate':
      return {
        ...BASE,
        messageKey: 'settings.about.status.upToDateCheckedAt',
        messageParams: { time: opts.formatRelativeTime(status.lastCheckedAt) },
        action: 'check',
      }
    case 'notChecked':
      return { ...BASE, messageKey: 'settings.about.status.notChecked', action: 'check' }
  }
}

/** Whether a manual check result should produce the "You're up to date" toast. */
export function isConfirmedUpToDate(info: UpdateInfo): boolean {
  return info.updatesSupported !== false
    && !info.checking
    && !info.available
    && info.downloadState !== 'error'
}

/** Kill-switch name shown when an older main process doesn't say which env var is set. */
export const UPDATE_KILL_SWITCH_ENV = 'MUSKEG_DISABLE_UPDATES'

/** The "Check for updates automatically" switch in Settings → About. */
export interface AutoCheckToggleView {
  /** Hidden while loading and on builds that never check (dev, macOS, non-AppImage Linux, web). */
  visible: boolean
  checked: boolean
  disabled: boolean
  /** The env kill switch is set: shown off and locked, with a note saying why. */
  lockedByEnv: boolean
  /** Name of the env var for the note (never translated). Set only when lockedByEnv. */
  envName?: string
}

const HIDDEN_TOGGLE: AutoCheckToggleView = { visible: false, checked: false, disabled: true, lockedByEnv: false }

export function getAutoCheckToggleView(info: UpdateInfo | null, opts: GetUpdateStatusOptions = {}): AutoCheckToggleView {
  if (!info || opts.isWeb) return HIDDEN_TOGGLE
  // The env var always wins: off and locked, whatever the stored preference says.
  if (info.updatesSupported === false && info.unsupportedReason === 'disabled') {
    return { visible: true, checked: false, disabled: true, lockedByEnv: true, envName: info.disabledByEnv || UPDATE_KILL_SWITCH_ENV }
  }
  if (info.updatesSupported === false) return HIDDEN_TOGGLE
  return { visible: true, checked: info.autoCheckEnabled ?? true, disabled: false, lockedByEnv: false }
}
