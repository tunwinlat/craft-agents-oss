/**
 * The renderer's shared image loaders (see `cached-loader.ts`) and the one place a
 * `PRIVATE_LOCKED` refusal on a file read reaches the window (#101).
 *
 * File reads in a private session fail with `PRIVATE_LOCKED` when this connection's unlock has
 * expired on the server (30 min without reaching a private session) or was lost with a new
 * connection. Image components only know "failed", so the window kept showing Private as
 * unlocked while every image stayed broken. The handler registered by App locks Private for the
 * window, which brings up the locked view and the PIN prompt; opening the session again then
 * reloads its images.
 */

import { isPrivateLockedError } from '../atoms/private-sessions'
import { createCachedLoader } from './cached-loader'

let privateLockedHandler: (() => void) | null = null

/** App registers what to do when a file read is refused with PRIVATE_LOCKED (lock Private here). */
export function setPrivateLockedFileHandler(handler: (() => void) | null): void {
  privateLockedHandler = handler
}

/** Rethrows `error`, telling the window first when it is a PRIVATE_LOCKED refusal. */
export function rethrowReportingPrivateLock(error: unknown): never {
  if (isPrivateLockedError(error)) privateLockedHandler?.()
  throw error
}

/** `readFileDataUrl`: full-size image as a data URL (image-preview blocks, the image overlay). */
export const fileDataUrlLoader = createCachedLoader(
  (path) => window.electronAPI.readFileDataUrl(path),
  { onPrivateLocked: () => privateLockedHandler?.() },
)

const PREVIEW_KEY_SEPARATOR = ':'

/** `readFilePreviewDataUrl`: small server-resized preview (session files sidebar, web UI). */
export const filePreviewDataUrlLoader = createCachedLoader(
  (key) => {
    const at = key.indexOf(PREVIEW_KEY_SEPARATOR)
    return window.electronAPI.readFilePreviewDataUrl(key.slice(at + 1), Number(key.slice(0, at)))
  },
  { onPrivateLocked: () => privateLockedHandler?.(), concurrency: 4 },
)

export function loadFilePreviewDataUrl(path: string, maxSize: number): Promise<string> {
  return filePreviewDataUrlLoader.load(`${maxSize}${PREVIEW_KEY_SEPARATOR}${path}`)
}

/** Drop every cached image (Private locked: its images must not stay in memory). */
export function clearFileLoaderCaches(): void {
  fileDataUrlLoader.clear()
  filePreviewDataUrlLoader.clear()
}
