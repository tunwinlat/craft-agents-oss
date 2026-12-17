/**
 * The renderer (and any Web UI client) can reach file:read, readFileBinary, readFileDataUrl and
 * readFilePreviewDataUrl, which validate with `validateFilePath`. The app's own config dir holds
 * the server token and every saved remote-server token, so those files must be refused however
 * the path is spelled (#124). Workspaces, docs and ordinary files stay readable.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
import type { HandlerFn, RpcServer } from '../../transport/types'
import type { HandlerDeps } from '../handler-deps'
import { registerFilesHandlers } from '../rpc/files'
import { validateFilePath } from '../utils'

const FAKE_TOKEN = 'fake-server-token-0123456789'
const SYNTHETIC_CONFIG = JSON.stringify({ serverConfig: { token: FAKE_TOKEN }, remoteServers: [{ token: 'fake-remote-token' }] })

const root = realpathSync(mkdtempSync(join(tmpdir(), 'cfg-secrets-')))
const home = join(root, 'home')
const configDir = join(home, '.craft-agent')
const outsideConfigDir = join(root, 'outside', 'state') // config dir that is not under home (but is under tmp)
const links = join(home, 'links')

const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, CRAFT_CONFIG_DIR: process.env.CRAFT_CONFIG_DIR }

function seed(dir: string) {
  mkdirSync(join(dir, 'workspaces', 'ws1', 'sessions'), { recursive: true })
  mkdirSync(join(dir, 'docs'), { recursive: true })
  mkdirSync(join(dir, 'logs'), { recursive: true })
  writeFileSync(join(dir, 'config.json'), SYNTHETIC_CONFIG)
  writeFileSync(join(dir, 'config.json.bak-2026-12-17'), SYNTHETIC_CONFIG)
  writeFileSync(join(dir, 'config-defaults.json'), '{}')
  writeFileSync(join(dir, 'credentials.enc'), 'MUSKEG1-binary')
  writeFileSync(join(dir, 'credentials.enc.legacy-craft-v2.bak'), 'CRAFT01-binary')
  writeFileSync(join(dir, 'credentials.enc.corrupt-123'), 'x')
  writeFileSync(join(dir, 'preferences.json'), '{}')
  writeFileSync(join(dir, '.server.lock'), '{}')
  writeFileSync(join(dir, 'logs', 'server.log'), 'log')
  writeFileSync(join(dir, 'workspaces', 'ws1', 'notes.md'), 'workspace note')
  writeFileSync(join(dir, 'docs', 'sources.md'), 'docs')
}

beforeAll(() => {
  mkdirSync(links, { recursive: true })
  seed(configDir)
  seed(outsideConfigDir)
  writeFileSync(join(home, 'readme.txt'), 'normal file')
  symlinkSync(join(configDir, 'config.json'), join(links, 'to-config'))
  symlinkSync(configDir, join(links, 'to-dir'))
  symlinkSync(join(configDir, 'credentials.enc'), join(links, 'to-creds'))
  symlinkSync(join(configDir, 'config.json.bak-2026-12-17'), join(links, 'to-bak'))
  symlinkSync(join(outsideConfigDir, 'config.json'), join(links, 'to-outside-config'))
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.CRAFT_CONFIG_DIR = configDir
})

afterAll(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  rmSync(root, { recursive: true, force: true })
})

const DENIED = 'cannot read sensitive files'

describe('validateFilePath refuses the app config secrets', () => {
  it('refuses config.json by its direct path', async () => {
    await expect(validateFilePath(join(configDir, 'config.json'))).rejects.toThrow(DENIED)
  })

  it('refuses the ~/ form', async () => {
    // `~` expands against os.homedir(), which a test cannot move, so use the default config dir
    // (~/.craft-agent). Nothing is read: the path is refused by name before any file access.
    delete process.env.CRAFT_CONFIG_DIR
    try {
      await expect(validateFilePath('~/.craft-agent/config.json')).rejects.toThrow(DENIED)
      await expect(validateFilePath('~/.craft-agent/config.json.bak-2026-12-17')).rejects.toThrow(DENIED)
      await expect(validateFilePath('~/.craft-agent/credentials.enc')).rejects.toThrow(DENIED)
    } finally {
      process.env.CRAFT_CONFIG_DIR = configDir
    }
  })

  it('refuses .. traversal that lands on config.json', async () => {
    await expect(validateFilePath(join(home, 'readme-dir', '..', '.craft-agent', 'config.json'))).rejects.toThrow(DENIED)
    await expect(validateFilePath(`${configDir}/workspaces/ws1/../../config.json`)).rejects.toThrow(DENIED)
  })

  it('refuses a symlink elsewhere under home that points at config.json', async () => {
    await expect(validateFilePath(join(links, 'to-config'))).rejects.toThrow(DENIED)
  })

  it('refuses a path through a symlink to the config dir', async () => {
    await expect(validateFilePath(join(links, 'to-dir', 'config.json'))).rejects.toThrow(DENIED)
    await expect(validateFilePath(join(links, 'to-dir', 'credentials.enc'))).rejects.toThrow(DENIED)
  })

  it('refuses dated config backups, directly and through a symlink', async () => {
    await expect(validateFilePath(join(configDir, 'config.json.bak-2026-12-17'))).rejects.toThrow(DENIED)
    await expect(validateFilePath(join(links, 'to-bak'))).rejects.toThrow(DENIED)
  })

  it('refuses credentials.enc and its siblings', async () => {
    for (const name of ['credentials.enc', 'credentials.enc.legacy-craft-v2.bak', 'credentials.enc.corrupt-123']) {
      await expect(validateFilePath(join(configDir, name))).rejects.toThrow(DENIED)
    }
    await expect(validateFilePath(join(links, 'to-creds'))).rejects.toThrow(DENIED)
  })

  it('refuses the other private config-dir entries (preferences, defaults, logs, server lock)', async () => {
    for (const name of ['config-defaults.json', 'preferences.json', '.server.lock', join('logs', 'server.log')]) {
      await expect(validateFilePath(join(configDir, name))).rejects.toThrow(DENIED)
    }
  })

  it('refuses the secrets even when the caller lists the config dir as an allowed directory', async () => {
    await expect(validateFilePath(join(configDir, 'config.json'), [configDir])).rejects.toThrow(DENIED)
  })

  it('refuses when the config dir lies outside the home folder', async () => {
    process.env.CRAFT_CONFIG_DIR = outsideConfigDir
    try {
      await expect(validateFilePath(join(outsideConfigDir, 'config.json'))).rejects.toThrow(DENIED)
      await expect(validateFilePath(join(outsideConfigDir, 'config.json.bak-2026-12-17'))).rejects.toThrow(DENIED)
      await expect(validateFilePath(join(outsideConfigDir, 'credentials.enc'))).rejects.toThrow(DENIED)
      await expect(validateFilePath(join(outsideConfigDir, 'config.json'), [outsideConfigDir])).rejects.toThrow(DENIED)
      await expect(validateFilePath(join(links, 'to-outside-config'))).rejects.toThrow(DENIED)
      // the default config dir is an ordinary folder now, not protected
      await expect(validateFilePath(join(configDir, 'config.json'))).resolves.toBe(join(configDir, 'config.json'))
    } finally {
      process.env.CRAFT_CONFIG_DIR = configDir
    }
  })

  it('still allows ordinary files under home and workspace / docs files under the config dir', async () => {
    expect(await validateFilePath(join(home, 'readme.txt'))).toBe(join(home, 'readme.txt'))
    expect(await validateFilePath(join(configDir, 'workspaces', 'ws1', 'notes.md'))).toBe(join(configDir, 'workspaces', 'ws1', 'notes.md'))
    expect(await validateFilePath(join(configDir, 'docs', 'sources.md'))).toBe(join(configDir, 'docs', 'sources.md'))
  })
})

describe('file read RPCs refuse the app config secrets', () => {
  const handlers = new Map<string, HandlerFn>()
  const server: RpcServer = {
    handle(channel, handler) { handlers.set(channel, handler) },
    push() {},
    async invokeClient() { return undefined },
    hasClientCapability() { return false },
    findClientsWithCapability() { return [] },
  }
  const deps = {
    platform: { logger: { debug() {}, info() {}, warn() {}, error() {} } },
    sessionManager: {
      async waitForSessionsLoaded() {},
      async waitForInit() {},
      getSessions: () => [],
    },
  } as unknown as HandlerDeps
  registerFilesHandlers(server, deps)

  const ctx = { clientId: 'renderer', workspaceId: undefined, webContentsId: undefined } as never
  const call = (channel: string, ...args: unknown[]) => handlers.get(channel)!(ctx, ...args)

  const READ_CHANNELS = [
    RPC_CHANNELS.file.READ,
    RPC_CHANNELS.file.READ_BINARY,
    RPC_CHANNELS.file.READ_DATA_URL,
    RPC_CHANNELS.file.READ_PREVIEW_DATA_URL,
  ]

  for (const channel of READ_CHANNELS) {
    it(`${channel} never returns the token`, async () => {
      const targets = [
        join(configDir, 'config.json'),
        join(links, 'to-config'),
        join(links, 'to-dir', 'config.json'),
        join(configDir, 'config.json.bak-2026-12-17'),
        join(configDir, 'credentials.enc'),
      ]
      for (const target of targets) {
        let result: unknown
        let error: unknown
        try { result = await call(channel, target) } catch (e) { error = e }
        expect(error).toBeInstanceOf(Error)
        expect((error as Error).message).toContain(DENIED)
        expect(String(result ?? '')).not.toContain(FAKE_TOKEN)
        expect((error as Error).message).not.toContain(FAKE_TOKEN)
      }
    })
  }

  it('file:read still returns a normal file and a workspace file', async () => {
    expect(await call(RPC_CHANNELS.file.READ, join(home, 'readme.txt'))).toBe('normal file')
    expect(await call(RPC_CHANNELS.file.READ, join(configDir, 'workspaces', 'ws1', 'notes.md'))).toBe('workspace note')
  })
})
