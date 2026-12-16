/**
 * Keep an app window on the app: a link or script may not navigate the window to another page
 * or open a new window. Such URLs go to the caller's `openExternal`, which applies the URL-safety
 * rules (the same ones the OPEN_URL handler uses) and hands them to the OS browser.
 */

export interface GuardedWebContents {
  setWindowOpenHandler(handler: (details: { url: string }) => { action: 'deny' }): void
  on(event: 'will-navigate', listener: (event: { preventDefault(): void }, url: string) => void): unknown
}

export function installNavigationGuards(
  contents: GuardedWebContents,
  options: {
    isAppUrl: (url: string) => boolean
    openExternal: (url: string, context: 'window-open' | 'will-navigate') => void
  },
): void {
  // window.open / target=_blank / middle-click
  contents.setWindowOpenHandler((details) => {
    options.openExternal(details.url, 'window-open')
    return { action: 'deny' }
  })

  // Top navigation: only the actual app shell (file:// in prod, the Vite dev server in dev) may load
  contents.on('will-navigate', (event, url) => {
    if (options.isAppUrl(url)) return
    event.preventDefault()
    options.openExternal(url, 'will-navigate')
  })
}
