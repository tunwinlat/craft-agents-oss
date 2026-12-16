/**
 * Which URLs are the app's own renderer pages: the packaged `file://` shell (index.html,
 * crafty.html and the assets next to them) or, in development, the Vite dev server's origin.
 *
 * Used by the navigation guards (a page may not navigate away from the app) and by the renderer
 * transport (only a frame showing one of these pages may use a transport host).
 */

import { join, resolve, sep } from 'path'
import { fileURLToPath } from 'url'

export interface RendererUrlConfig {
  /** `VITE_DEV_SERVER_URL`, when running against the dev server. */
  devServerUrl?: string
  /** Directory the packaged renderer is loaded from (`<dist>/renderer`). */
  rendererRoot: string
}

/** The config for this process. `__dirname` is the directory of the bundled main.cjs. */
export function currentRendererUrlConfig(): RendererUrlConfig {
  return {
    devServerUrl: process.env.VITE_DEV_SERVER_URL,
    rendererRoot: resolve(join(__dirname, 'renderer')),
  }
}

export function isRendererAppUrl(url: unknown, config: RendererUrlConfig = currentRendererUrlConfig()): boolean {
  if (typeof url !== 'string' || url === '') return false

  if (config.devServerUrl) {
    try {
      if (new URL(url).origin === new URL(config.devServerUrl).origin) return true
    } catch {
      // Fall through to file:// handling below.
    }
  }

  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'file:') return false
    // A file URL with a host is a network path on Windows (file://server/share)
    if (parsed.hostname !== '') return false

    const filePath = resolve(fileURLToPath(parsed))
    const root = resolve(config.rendererRoot)
    return filePath === join(root, 'index.html') || filePath.startsWith(root + sep)
  } catch {
    return false
  }
}
