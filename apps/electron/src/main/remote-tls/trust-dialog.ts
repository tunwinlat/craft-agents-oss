/**
 * The confirmation dialog for trusting a server certificate. Pure (the translator is passed in) so
 * the parts that matter for safety can be tested: the fingerprint is on screen, and declining is
 * what Enter and Escape do.
 */

import type { TrustPromptRequest } from './cert-trust'

export type Translate = (key: string, options?: Record<string, unknown>) => string

/** Index of the "trust" button; button 0 declines. */
export const TRUST_BUTTON_INDEX = 1

export interface TrustDialogOptions {
  type: 'warning'
  title: string
  message: string
  detail: string
  buttons: [string, string]
  defaultId: 0
  cancelId: 0
  noLink: true
}

export function buildTrustDialog(request: TrustPromptRequest, t: Translate): TrustDialogOptions {
  const unknown = t('remoteTls.unknown')
  const values = {
    endpoint: request.endpoint,
    fingerprint: request.fingerprint256,
    previous: request.previousFingerprint256 ?? unknown,
    reason: request.authorizationError ?? unknown,
    subject: request.subject ?? unknown,
    issuer: request.issuer ?? unknown,
    validFrom: request.validFrom ?? unknown,
    validTo: request.validTo ?? unknown,
  }
  const kind = request.changed ? 'changed' : 'untrusted'
  return {
    type: 'warning',
    title: t(`remoteTls.${kind}.title`),
    message: t(`remoteTls.${kind}.message`, values),
    detail: t(`remoteTls.${kind}.detail`, values),
    // Declining is the first, default and Escape choice; trusting needs a deliberate click.
    buttons: [t('remoteTls.cancelButton'), t(`remoteTls.${kind}.trustButton`)],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  }
}
