/**
 * Native Codex (ChatGPT) sign-in helpers shared by the settings page and the onboarding hook.
 * Both run in Electron and in the browser Web UI, so neither may assume the server could open a
 * browser for the device code (the Web UI has no `client:openExternal` capability).
 */

export type NativeCodexSignOutResult = { ok: true } | { ok: false; error: string }

/**
 * Sign out of ChatGPT on the server. The RPC reports failure as `{ success: false, error }`
 * rather than rejecting, so callers must not treat a resolved promise as success.
 */
export async function signOutOfNativeCodex(
  api: { logoutCodex(): Promise<{ success: boolean; error?: string }> },
): Promise<NativeCodexSignOutResult> {
  try {
    const result = await api.logoutCodex()
    if (result?.success) return { ok: true }
    return { ok: false, error: result?.error?.trim() || 'Sign-out failed' }
  } catch (error) {
    return { ok: false, error: error instanceof Error && error.message ? error.message : 'Sign-out failed' }
  }
}

/**
 * The device-code verification page as a link target: an absolute https URL, or null.
 * The value comes from the server, so anything else is not rendered as a link.
 */
export function nativeCodexVerificationUrl(uri: string | undefined): string | null {
  if (!uri) return null
  try {
    const url = new URL(uri.trim())
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null
  } catch {
    return null
  }
}
