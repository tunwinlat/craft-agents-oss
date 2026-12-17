/**
 * HTML entry points that `vite build` bundles into the packaged renderer (`dist/renderer`).
 *
 * `playground.html` (the component playground, `bun run playground:dev`) is deliberately absent: it carries
 * a dev-only CSP (`https:` in `connect-src`, loopback sources) and sits under the renderer root, so
 * shipping it would give a compromised window a same-origin page that the navigation guard accepts and
 * that has a loose CSP (issue #124). Under `vite serve` Vite still serves it from the renderer root,
 * which is all the playground needs.
 */
import { resolve } from 'path'

export function rendererBuildInput(dir: string): Record<string, string> {
  return {
    main: resolve(dir, 'src/renderer/index.html'),
    'browser-toolbar': resolve(dir, 'src/renderer/browser-toolbar.html'),
    'browser-empty-state': resolve(dir, 'src/renderer/browser-empty-state.html'),
    // Crafty (spike): the transparent companion/panel window
    crafty: resolve(dir, 'src/renderer/crafty.html'),
  }
}
