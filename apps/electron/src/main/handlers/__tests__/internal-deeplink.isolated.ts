/**
 * Deep-link trust (security review B1): only app-built links are trusted.
 *
 * - shell:openInternalDeepLink (Electron main) marks navigations trusted.
 * - Generic shell:openUrl stays untrusted (see server-core system.open-url.test.ts).
 * - Markdown / link-interceptor code never reaches the trusted path.
 */
import { describe, expect, it, mock } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'fs'
import { join, resolve } from 'path'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import type { RpcServer, HandlerFn } from '@craft-agent/server-core/transport'
import type { HandlerDeps } from '../handler-deps'

mock.module('electron', () => ({
  app: { isPackaged: false, getAppPath: () => '/', quit: () => {}, dock: { setIcon: () => {}, setBadge: () => {} } },
  BrowserWindow: { fromWebContents: () => null, getFocusedWindow: () => null, getAllWindows: () => [] },
  shell: { openExternal: async () => {} },
  nativeImage: { createFromPath: () => ({ isEmpty: () => true }), createFromDataURL: () => ({}) },
  Notification: class { static isSupported() { return false } },
  webContents: { fromId: () => null },
  screen: {},
  ipcMain: { handle: () => {}, on: () => {} },
  nativeTheme: { shouldUseDarkColors: false },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showMessageBox: async () => ({ response: 0 }) },
  BrowserView: class {},
  Menu: { buildFromTemplate: () => ({ popup: () => {} }) },
  session: {},
}))

const { registerSystemGuiHandlers } = await import('../system')

function setup() {
  const handlers = new Map<string, HandlerFn>()
  const server: RpcServer = {
    handle(channel, handler) { handlers.set(channel, handler) },
    push() {},
    async invokeClient() {},
    hasClientCapability() { return false },
    findClientsWithCapability() { return [] },
  }
  const window = {
    isMinimized: () => false,
    restore: () => {},
    focus: () => {},
    isDestroyed: () => false,
    webContents: { id: 22, isLoading: () => false, isDestroyed: () => false, once: () => {} },
  }
  const sent: unknown[][] = []
  const created: Array<Record<string, unknown>> = []
  const windowManager = {
    getRpcEventSink: () => (...args: unknown[]) => { sent.push(args) },
    getClientIdForWindow: () => 'client-22',
    getFocusedWindow: () => window,
    getLastActiveWindow: () => window,
    getAllWindows: () => [{ window, workspaceId: 'ws-1' }],
    getWorkspaceForWindow: () => 'ws-1',
    focusOrCreateWindow: () => window,
    createWindow: (opts: Record<string, unknown>) => { created.push(opts); return window },
  }
  const deps = {
    sessionManager: {},
    platform: { logger: console },
    windowManager,
  } as unknown as HandlerDeps
  registerSystemGuiHandlers(server, deps)
  const handler = handlers.get(RPC_CHANNELS.shell.OPEN_INTERNAL_DEEPLINK)
  if (!handler) throw new Error('OPEN_INTERNAL_DEEPLINK not registered')
  const ctx = { clientId: 'client-22', workspaceId: 'ws-1', webContentsId: 22 }
  return { handler, ctx, sent, created }
}

describe('shell:openInternalDeepLink', () => {
  it('marks app-built links trusted and keeps their params', async () => {
    const { handler, ctx, sent } = setup()
    await handler(ctx as never, 'muskeghub://action/new-session?input=hi&send=true&mode=allow-all')
    expect(sent).toHaveLength(1)
    expect(sent[0]![0]).toBe(RPC_CHANNELS.deeplink.NAVIGATE)
    expect(sent[0]![2]).toEqual({
      view: undefined,
      action: 'new-session',
      actionParams: { input: 'hi', send: 'true', mode: 'allow-all' },
      trusted: true,
    })
  })

  it('opens window=focused links in a new window with trust carried over', async () => {
    const { handler, ctx, created } = setup()
    await handler(ctx as never, 'muskeghub://sources/source/github?window=focused')
    expect(created).toHaveLength(1)
    expect(created[0]!.initialDeepLinkTrusted).toBe(true)
  })

  it('refuses anything that is not an app deep link', async () => {
    const { handler, ctx, sent } = setup()
    for (const url of ['https://example.com', 'javascript:alert(1)', 'file:///etc/passwd', 'muskeg://settings', 42]) {
      await expect(handler(ctx as never, url as never)).rejects.toThrow()
    }
    expect(sent).toEqual([])
  })
})

describe('markdown and link-interceptor paths never use the trusted channel', () => {
  const repo = resolve(import.meta.dir, '../../../../../..')

  function sourceFiles(dir: string): string[] {
    const out: string[] = []
    for (const name of readdirSync(dir)) {
      if (name === 'node_modules' || name === '__tests__') continue
      const path = join(dir, name)
      if (statSync(path).isDirectory()) out.push(...sourceFiles(path))
      else if (/\.(ts|tsx)$/.test(name) && !/\.(test|isolated)\.tsx?$/.test(name)) out.push(path)
    }
    return out
  }

  it('useLinkInterceptor, the shared markdown/UI package and the platform openUrl adapter do not call openInternalDeepLink', () => {
    const files = [
      join(repo, 'apps/electron/src/renderer/hooks/useLinkInterceptor.ts'),
      join(repo, 'apps/electron/src/renderer/App.tsx'),
      ...sourceFiles(join(repo, 'packages/ui/src')),
    ]
    const offenders = files.filter((f) => readFileSync(f, 'utf8').includes('openInternalDeepLink'))
    expect(offenders).toEqual([])
  })

  it('links navigated inside the app window (markdown middle-click, window.open, <a href>) are untrusted', () => {
    // Static check: WindowManager needs a full BrowserWindow to exercise directly.
    const source = readFileSync(join(repo, 'apps/electron/src/main/window-manager.ts'), 'utf8')
    const start = source.indexOf('  openExternalFromRenderer(url: string')
    const end = source.indexOf('\n  }\n', start)
    const body = source.slice(start, end)
    expect(start).toBeGreaterThan(-1)
    expect(body).toContain('trusted: false')
    expect(body).not.toContain('trusted: true')
  })
})
