/**
 * Permission policy for the app's own windows (Electron's default session).
 *
 * Without handlers Chromium grants most web permissions, and a compromised renderer could use
 * `navigator.clipboard.readText()` to read back whatever main just put on the clipboard (for
 * example a copied server token). The policy is deny by default; only what the renderer really
 * uses is allowed.
 *
 * Allowed:
 * - `clipboard-sanitized-write`: every Copy button calls `navigator.clipboard.writeText()`.
 * - `fullscreen`: HTML element fullscreen (media and image viewers).
 *
 * Everything else is denied, including `clipboard-read`, `clipboard-write`, `media`, `geolocation`
 * and `notifications`. Desktop notifications go through main (`electronAPI.showNotification`), and
 * no renderer code reads the clipboard: pasting into inputs is a native action that this
 * permission doesn't gate.
 *
 * The browser pane uses its own partition with its own, looser handlers (browser-pane-manager.ts).
 */

import type { Session } from 'electron'

export const APP_ALLOWED_PERMISSIONS: ReadonlySet<string> = new Set([
  'clipboard-sanitized-write',
  'fullscreen',
])

export function isAppPermissionAllowed(permission: string): boolean {
  return APP_ALLOWED_PERMISSIONS.has(permission)
}

/** Installs the deny-by-default policy on `ses`. */
export function installAppSessionPermissions(
  ses: Pick<Session, 'setPermissionRequestHandler' | 'setPermissionCheckHandler'>,
  log: (kind: 'check' | 'request', permission: string, origin: string) => void = () => {},
): void {
  ses.setPermissionCheckHandler((_webContents, permission, requestingOrigin) => {
    const allowed = isAppPermissionAllowed(permission)
    if (!allowed) log('check', permission, requestingOrigin)
    return allowed
  })
  ses.setPermissionRequestHandler((_webContents, permission, callback, details) => {
    const allowed = isAppPermissionAllowed(permission)
    if (!allowed) log('request', permission, details?.requestingUrl ?? 'unknown')
    callback(allowed)
  })
}
