import type { WebPreferences } from 'electron'

/**
 * The hardened base for every window that loads the app's renderer with `bootstrap-preload.cjs`
 * (the main windows and the Crafty window): sandboxed, context-isolated, no Node.
 *
 * The preload therefore has only `contextBridge`, `ipcRenderer` and `webUtils`. Everything that
 * needs Node (server connections, OAuth loopback listener, shell, dialogs) runs in main behind
 * `renderer-transport/`. Callers add their own options (webviewTag, additionalArguments, ...) on top.
 */
export function buildRendererWebPreferences(preloadPath: string): WebPreferences {
  return {
    preload: preloadPath,
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
  }
}
