/**
 * What the Settings → Sharing switch does when flipped (#71), kept apart from
 * the component so it can be tested without rendering.
 */

import type { ShareKindStatus } from '@craft-agent/shared/sharing/policy'

export interface SharingToggleDeps {
  ensureConsent: (kind: ShareKindStatus['kind']) => Promise<boolean>
  turnOff: (kind: ShareKindStatus['kind']) => Promise<void>
  setBusy: (busy: boolean) => void
  onError: (error: unknown) => void
}

/**
 * Turning on opens the consent dialog, which shows its own busy state while
 * it records consent. The switch must stay enabled meanwhile: a disabled
 * switch can't take focus back when the dialog is cancelled, and focus would
 * fall to <body>. Only the turn-off call marks the switch busy.
 */
export async function runSharingToggle(kindStatus: ShareKindStatus, next: boolean, deps: SharingToggleDeps): Promise<void> {
  if (next) {
    try {
      await deps.ensureConsent(kindStatus.kind)
    } catch (error) {
      deps.onError(error)
    }
    return
  }
  deps.setBusy(true)
  try {
    await deps.turnOff(kindStatus.kind)
  } catch (error) {
    deps.onError(error)
  } finally {
    deps.setBusy(false)
  }
}
