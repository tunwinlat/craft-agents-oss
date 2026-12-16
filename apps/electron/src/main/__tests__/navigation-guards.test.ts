import { describe, expect, it, mock } from 'bun:test'
import { installNavigationGuards, type GuardedWebContents } from '../navigation-guards'
import { isRendererAppUrl } from '../renderer-url'

function fakeContents() {
  let openHandler: ((details: { url: string }) => { action: 'deny' }) | null = null
  const navigate: Array<(event: { preventDefault(): void }, url: string) => void> = []
  const contents: GuardedWebContents = {
    setWindowOpenHandler: (handler) => { openHandler = handler },
    on: (_event, listener) => { navigate.push(listener) },
  }
  return {
    contents,
    open: (url: string) => openHandler!({ url }),
    navigate: (url: string) => {
      const event = { prevented: false, preventDefault() { this.prevented = true } }
      for (const listener of navigate) listener(event, url)
      return event.prevented
    },
  }
}

const config = { rendererRoot: '/path/to/dist/renderer' }

describe('installNavigationGuards', () => {
  function setup() {
    const f = fakeContents()
    const openExternal = mock((_url: string, _context: string) => {})
    installNavigationGuards(f.contents, { isAppUrl: url => isRendererAppUrl(url, config), openExternal })
    return { ...f, openExternal }
  }

  it('denies window.open and sends the URL to the safe external path', () => {
    const t = setup()
    expect(t.open('https://example.com/docs')).toEqual({ action: 'deny' })
    expect(t.openExternal).toHaveBeenCalledWith('https://example.com/docs', 'window-open')
  })

  it('blocks navigation away from the app and hands the URL to the safe external path', () => {
    const t = setup()
    expect(t.navigate('https://evil.example/')).toBe(true)
    expect(t.openExternal).toHaveBeenCalledWith('https://evil.example/', 'will-navigate')
  })

  it('lets the window navigate within the app shell', () => {
    const t = setup()
    expect(t.navigate('file:///path/to/dist/renderer/crafty.html')).toBe(false)
    expect(t.openExternal).not.toHaveBeenCalled()
  })
})

describe('isRendererAppUrl', () => {
  it('accepts the dev server origin only when one is configured', () => {
    const dev = { ...config, devServerUrl: 'http://localhost:5173/' }
    expect(isRendererAppUrl('http://localhost:5173/crafty.html', dev)).toBe(true)
    expect(isRendererAppUrl('http://localhost:5173/crafty.html', config)).toBe(false)
    expect(isRendererAppUrl('https://localhost:5173/', dev)).toBe(false)
  })

  it('refuses non-string input and malformed URLs', () => {
    for (const value of [undefined, null, 5, {}, '', 'nope']) expect(isRendererAppUrl(value, config)).toBe(false)
  })
})
