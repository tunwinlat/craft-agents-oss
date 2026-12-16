import { beforeEach, describe, expect, it, mock } from 'bun:test'

// Isolated: replaces the electron module and heavy collaborators for this file only.
// Captures the BrowserWindow constructor options of the real WindowManager and Crafty controller.
const created: Array<{ options: any }> = []

function fakeWebContents() {
  let nextId = 100
  return {
    id: nextId++,
    on: () => {}, once: () => {}, send: () => {}, isDestroyed: () => false,
    setWindowOpenHandler: () => {}, setZoomFactor: () => {},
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
})
