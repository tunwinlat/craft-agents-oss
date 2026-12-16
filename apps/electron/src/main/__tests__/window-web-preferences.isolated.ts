import { beforeEach, describe, expect, it, mock } from 'bun:test'

// Isolated: replaces the electron module and heavy collaborators for this file only.
// Captures the BrowserWindow constructor options of the real WindowManager and Crafty controller.
const created: Array<{ options: any }> = []

function fakeWebContents() {
  let nextId = 100
  const listeners: Record<string, Array<(...args: any[]) => void>> = {}
  const windowOpen: { handler: ((details: { url: string }) => { action: string }) | null } = { handler: null }
  return {
    id: nextId++,
    on: (event: string, listener: (...args: any[]) => void) => { (listeners[event] ??= []).push(listener) },
    once: () => {}, send: () => {}, isDestroyed: () => false,
    listeners,
    setWindowOpenHandler: (handler: (details: { url: string }) => { action: string }) => { windowOpen.handler = handler },
    windowOpen, setZoomFactor: () => {},
    session: { addWordToSpellCheckerDictionary: () => {} },
  }
}

class FakeBrowserWindow {
  webContents = fakeWebContents()
  constructor(public options: any) { created.push({ options }) }
  on() {} once() {} loadURL() { return Promise.resolve() } loadFile() { return Promise.resolve() }
  isDestroyed() { return false }
  setTitle() {} setAlwaysOnTop() {} setVisibleOnAllWorkspaces() {} setIgnoreMouseEvents() {}
  static getAllWindows() { return [] }
  static getFocusedWindow() { return null }
  static fromWebContents() { return null }
  excludedFromShownWindowsMenu = false
}

const electronModule = {
  BrowserWindow: FakeBrowserWindow,
  app: { isPackaged: false, getName: () => 'test', getPath: () => '/tmp', on: () => {}, getVersion: () => '0' },
  clipboard: {}, shell: {}, Menu: { buildFromTemplate: () => ({ popup: () => {} }) },
  nativeTheme: { on: () => {}, removeListener: () => {}, shouldUseDarkColors: false },
  screen: { getDisplayNearestPoint: () => ({ bounds: { x: 0, y: 0, width: 800, height: 600 } }), getCursorScreenPoint: () => ({ x: 0, y: 0 }) },
  globalShortcut: {}, systemPreferences: {}, ipcMain: { handle: () => {}, on: () => {} },
  dialog: {}, nativeImage: {}, session: {}, webContents: {}, utilityProcess: {},
}
mock.module('electron', () => electronModule)
mock.module('../logger', () => {
  const log = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, scope: () => log }
  return {
    default: log, isDebugMode: false,
    mainLog: log, sessionLog: log, handlerLog: log, windowLog: log, agentLog: log, searchLog: log,
    messagingGatewayLog: log, autoUpdateLog: log,
    messagingGatewayLogPath: '/path/to/log', autoUpdateLogPath: '/path/to/log',
    getAutoUpdateLogFilePath: () => '/path/to/log', getLogFilePath: () => '/path/to/log',
    getMessagingGatewayLogFilePath: () => '/path/to/log',
  }
})

const { WindowManager } = await import('../window-manager')
const { buildRendererWebPreferences } = await import('../renderer-web-preferences')
const { CraftyController } = await import('../crafty/controller')

function expectSandboxed(webPreferences: any) {
  expect(webPreferences.sandbox).toBe(true)
  expect(webPreferences.contextIsolation).toBe(true)
  expect(webPreferences.nodeIntegration).toBe(false)
  expect(webPreferences.webviewTag).toBe(false)
  expect(String(webPreferences.preload)).toMatch(/bootstrap-preload\.cjs$/)
}

describe('renderer web preferences', () => {
  beforeEach(() => { created.length = 0 })

  it('buildRendererWebPreferences is sandboxed, isolated and has no Node', () => {
    expect(buildRendererWebPreferences('/path/to/preload.cjs')).toEqual({
      preload: '/path/to/preload.cjs', contextIsolation: true, nodeIntegration: false, sandbox: true,
    })
  })

  it('the main window is created with sandbox: true, contextIsolation: true, nodeIntegration: false', () => {
    const manager = new WindowManager()
    manager.createWindow({ workspaceId: 'my-workspace' })
    expect(created.length).toBe(1)
    expectSandboxed(created[0].options.webPreferences)
  })

  it('a focused-mode main window is sandboxed too, and each window gets its own options', () => {
    const manager = new WindowManager()
    manager.createWindow({ workspaceId: 'ws-a' })
    manager.createWindow({ workspaceId: 'ws-b', focused: true })
    expect(created.length).toBe(2)
    for (const window of created) expectSandboxed(window.options.webPreferences)
  })

  it('the Crafty window (same preload) is sandboxed too', () => {
    // Skip the constructor (native host, global shortcut): only the window it builds is under test
    const controller = Object.create(CraftyController.prototype) as { createWindow(): unknown }
    controller.createWindow()
    expect(created.length).toBe(1)
    const prefs = created[0].options.webPreferences
    expectSandboxed(prefs)
    expect(prefs.spellcheck).toBe(false)
    expect(created[0].options.transparent).toBe(true)
  })

  it('the Crafty window has the same navigation guards as the main windows', () => {
    const opened: Array<[string, string]> = []
    const controller = Object.create(CraftyController.prototype) as { createWindow(): { webContents: any }; deps: unknown }
    controller.deps = { windowManager: { openExternalFromRenderer: (url: string, context: string) => { opened.push([url, context]) } } }
    const window = controller.createWindow()
    const contents = window.webContents

    // window.open is denied and the URL goes out through the safe path
    expect(contents.windowOpen.handler!({ url: 'https://example.com/' })).toEqual({ action: 'deny' })
    expect(opened).toEqual([['https://example.com/', 'crafty-window-open']])

    // navigating away is blocked and handled the same way; the app's own page may load
    const navigate = (url: string) => {
      const event = { prevented: false, preventDefault() { this.prevented = true } }
      for (const listener of contents.listeners['will-navigate']) listener(event, url)
      return event.prevented
    }
    expect(navigate('https://evil.example/')).toBe(true)
    expect(opened[1]).toEqual(['https://evil.example/', 'crafty-will-navigate'])
  })

  it('the main window denies window.open and blocks navigation away from the app', () => {
    const manager = new WindowManager()
    const opened: Array<[string, string]> = []
    ;(manager as any).openExternalFromRenderer = (url: string, context: string) => { opened.push([url, context]) }
    const window = manager.createWindow({ workspaceId: 'my-workspace' }) as any
    const contents = window.webContents
    expect(contents.windowOpen.handler({ url: 'https://example.com/' })).toEqual({ action: 'deny' })
    const event = { prevented: false, preventDefault() { this.prevented = true } }
    for (const listener of contents.listeners['will-navigate']) listener(event, 'https://evil.example/')
    expect(event.prevented).toBe(true)
    expect(opened).toEqual([['https://example.com/', 'window-open'], ['https://evil.example/', 'will-navigate']])
  })
})
