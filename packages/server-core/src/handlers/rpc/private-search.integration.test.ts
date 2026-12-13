/**
 * Content search vs. the Private lock, layer by layer (#13 criterion "searchSessionContent does not
 * scan or return private session files unless the caller is in the unlocked Private list", #14).
 *
 * The handler has three layers: (1) the ripgrep run excludes private session folders, (2) the
 * `includePrivate` option is honoured only for a connection that unlocked Private, (3) the results
 * are filtered again. A bug in any one layer is hidden by the others in an end-to-end assertion on
 * the results, so this reads the ripgrep command line the search logs (what is actually scanned)
 * and exercises the result filter with a session that turns private while ripgrep runs.
 *
 * Runs in a subprocess with its own CRAFT_CONFIG_DIR (config paths are captured at import time;
 * same pattern as private-unlock.integration.test.ts).
 */
import { expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

it('excludes private session folders from the ripgrep run unless an unlocked connection asks for them, and filters results again', () => {
  const configDir = mkdtempSync(join(tmpdir(), 'private-search-'))
  try {
    const result = Bun.spawnSync([process.execPath, '-e', `
      import assert from 'node:assert/strict'
      import { mkdirSync, writeFileSync } from 'node:fs'
      import { join } from 'node:path'
      import { addWorkspace, saveConfig } from '@craft-agent/shared/config'
      import { RPC_CHANNELS } from '@craft-agent/shared/protocol'
      import { setSearchPlatform } from './packages/server-core/src/services/search.ts'
      import { registerSessionsHandlers } from './packages/server-core/src/handlers/rpc/sessions.ts'
      import { PrivateUnlockStore } from './packages/server-core/src/sessions/private-access.ts'

      saveConfig({ workspaces: [], activeWorkspaceId: null, activeSessionId: null })
      const workspace = addWorkspace({ name: 'Test', rootPath: join(process.env.CRAFT_CONFIG_DIR, 'workspace') })
      const sessions = new Map()
      const addSession = (id, isPrivate) => {
        const dir = join(workspace.rootPath, 'sessions', id)
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, 'session.jsonl'), JSON.stringify({ id }) + '\\n' + JSON.stringify({ type: 'user', content: 'the needle is here' }) + '\\n')
        sessions.set(id, { id, workspaceId: workspace.id, workspaceName: 'Test', name: id, isPrivate: isPrivate || undefined, lastMessageAt: 1, messages: [], isProcessing: false, sessionFolderPath: dir })
      }
      addSession('pub-1', false)
      addSession('priv-1', true)

      // Lets a test make a session look non-private for the first getSessions(workspaceId) call of
      // the search (when the exclusion is computed) and private again for the result filter.
      let hidePrivateOnce = false
      const sessionManager = {
        async waitForSessionsLoaded() {},
        getSessions: (wsId) => {
          const list = [...sessions.values()].filter(s => !wsId || s.workspaceId === wsId).map(s => ({ ...s }))
          if (hidePrivateOnce && wsId) { hidePrivateOnce = false; return list.map(s => ({ ...s, isPrivate: undefined })) }
          return list
        },
        getSessionSnapshot: (id) => sessions.has(id) ? { ...sessions.get(id) } : null,
      }
      const handlers = new Map()
      const server = { handle: (c, h) => handlers.set(c, h), push() {}, async invokeClient() {}, hasClientCapability: () => false, findClientsWithCapability: () => [] }
      const ripgrepRuns = []
      const logger = {
        info() {}, warn() {}, error() {},
        debug(...args) { const line = args.join(' '); if (line.includes('Running ripgrep')) ripgrepRuns.push(line) },
      }
      const store = new PrivateUnlockStore()
      registerSessionsHandlers(server, { sessionManager, platform: { logger }, privateUnlocks: store })
      setSearchPlatform({ appRootPath: process.cwd(), resourcesPath: process.cwd(), isPackaged: false, logger })
      store.unlock('unlocked', workspace.id)

      // One search; returns the session ids found and whether ripgrep was told to skip priv-1
      const search = async (clientId, options) => {
        ripgrepRuns.length = 0
        const found = (await handlers.get(RPC_CHANNELS.sessions.SEARCH_CONTENT)({ clientId, workspaceId: workspace.id, webContentsId: null }, workspace.id, 'needle', undefined, options)).map(r => r.sessionId).sort()
        assert.equal(ripgrepRuns.length, 1, 'ripgrep ran once: ' + JSON.stringify(ripgrepRuns))
        return { found, skipsPrivate: ripgrepRuns[0].includes('-g !priv-1') }
      }

      // Layer 1: the ripgrep run itself never enters the private folder, unless an unlocked connection asks
      assert.deepEqual(await search('locked'), { found: ['pub-1'], skipsPrivate: true })
      assert.deepEqual(await search('unlocked'), { found: ['pub-1'], skipsPrivate: true })              // unlocked but did not ask
      assert.deepEqual(await search('unlocked', { includePrivate: false }), { found: ['pub-1'], skipsPrivate: true })
      // Layer 2: includePrivate from a connection that never unlocked is ignored, not just filtered later
      assert.deepEqual(await search('locked', { includePrivate: true }), { found: ['pub-1'], skipsPrivate: true })
      assert.deepEqual(await search('unlocked', { includePrivate: true }), { found: ['priv-1', 'pub-1'], skipsPrivate: false })
      // Another workspace's unlock does not count
      store.unlock('other-ws-only', 'some-other-workspace')
      assert.deepEqual(await search('other-ws-only', { includePrivate: true }), { found: ['pub-1'], skipsPrivate: true })

      // Layer 3: a session that became private while ripgrep ran (so it was not excluded) is dropped from the answer
      hidePrivateOnce = true
      assert.deepEqual(await search('locked'), { found: ['pub-1'], skipsPrivate: false })
      hidePrivateOnce = true
      assert.deepEqual(await search('locked', { includePrivate: true }), { found: ['pub-1'], skipsPrivate: false })

      console.log('PRIVATE_SEARCH_LAYERS_OK')
    `], {
      cwd: fileURLToPath(new URL('../../../../../', import.meta.url)),
      env: { ...process.env, CRAFT_CONFIG_DIR: configDir },
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(result.stderr.toString()).not.toContain('AssertionError')
    expect(result.exitCode).toBe(0)
    expect(result.stdout.toString()).toContain('PRIVATE_SEARCH_LAYERS_OK')
  } finally {
    rmSync(configDir, { recursive: true, force: true })
  }
}, 30_000)
