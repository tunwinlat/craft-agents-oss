import { afterAll, expect, it, mock, spyOn } from 'bun:test'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { HandlerDeps } from '../handlers/handler-deps'
import type { HandlerFn, RpcServer } from '../transport/types'

const configDir = mkdtempSync(join(tmpdir(), 'private-inheritance-'))
process.env.CRAFT_CONFIG_DIR = configDir
afterAll(() => rmSync(configDir, { recursive: true, force: true }))

// Exercise the actual agent callbacks with an inert backend and no provider calls.
const backend = await import('@craft-agent/shared/agent/backend')
mock.module('@craft-agent/shared/agent/backend', () => ({
  ...backend,
  createBackendFromResolvedContext: () => ({
    supportsBranching: false,
    postInit: async () => ({}),
    getSummarizeCallback: () => undefined,
    setPermissionMode: () => {},
    destroy: () => {},
  }),
}))

const { addWorkspace, saveConfig } = await import('@craft-agent/shared/config')
const { RPC_CHANNELS } = await import('@craft-agent/shared/protocol')
const { loadLabelConfig } = await import('@craft-agent/shared/labels/storage')
const { loadSession, sessionPersistenceQueue } = await import('@craft-agent/shared/sessions')
const { isTaskPrivate, setTaskPrivate, taskDir, taskYamlPath } = await import('@craft-agent/shared/tasks')
const { getSessionScopedToolCallbacks } = await import('../../../shared/src/agent/session-scoped-tool-callback-registry')
const { SessionManager, setSessionPlatform } = await import('./SessionManager')
const { assertPathReadable, PrivateUnlockStore } = await import('./private-access')
const { createPrivatePushFilter } = await import('./private-events')
const { registerFilesHandlers } = await import('../handlers/rpc/files')
const { registerSessionsHandlers } = await import('../handlers/rpc/sessions')
const { registerSettingsHandlers } = await import('../handlers/rpc/settings')
const { registerTasksHandlers } = await import('../handlers/rpc/tasks')

saveConfig({ workspaces: [], activeWorkspaceId: null, activeSessionId: null })
const logger = { info() {}, warn() {}, error() {}, debug() {} }
const platform = { logger, appRootPath: configDir, resourcesPath: configDir, isPackaged: false }
setSessionPlatform(platform as Parameters<typeof setSessionPlatform>[0])

function harness(name: string) {
  const workspace = addWorkspace({ name, rootPath: join(configDir, name) })
  const manager = new SessionManager()
  // The fixture creates every session through the production creation path and needs no startup watchers.
  manager.waitForSessionsLoaded = async () => {}
  const store = new PrivateUnlockStore()
  const handlers = new Map<string, HandlerFn>()
  const server = { handle(channel: string, handler: HandlerFn) { handlers.set(channel, handler) } } as RpcServer
  const deps = { sessionManager: manager, platform, privateUnlocks: store } as unknown as HandlerDeps
  registerFilesHandlers(server, deps)
  registerSessionsHandlers(server, deps)
  registerSettingsHandlers(server, deps)
  registerTasksHandlers(server, deps)
  const pushFilter = createPrivatePushFilter(id => manager.getSessionPrivacy(id), store)
  const announcements = new Map<string, { runtimePrivate?: boolean; storedPrivate?: boolean }>()
  manager.setEventSink((channel, _target, ...args) => {
    const event = args[0]
    if (channel !== RPC_CHANNELS.sessions.EVENT || event?.type !== 'session_created') return
    announcements.set(event.sessionId, {
      runtimePrivate: manager.getSessionSnapshot(event.sessionId)?.isPrivate,
      storedPrivate: loadSession(workspace.rootPath, event.sessionId)?.isPrivate,
    })
  })
  const call = async (clientId: string, channel: string, ...args: unknown[]) =>
    handlers.get(channel)!({ clientId, workspaceId: workspace.id, webContentsId: null }, ...args)
  const create = (client: string, options?: Parameters<typeof manager.createSession>[1]) =>
    call(client, RPC_CHANNELS.sessions.CREATE, workspace.id, options)
  const move = (client: string, id: string, isPrivate: boolean) =>
    call(client, RPC_CHANNELS.sessions.COMMAND, id, { type: 'setPrivate', isPrivate })
  const get = (client: string, id: string) => call(client, RPC_CHANNELS.sessions.GET_MESSAGES, id)
  return { workspace, manager, store, announcements, pushFilter, call, create, move, get }
}

function startAgent(manager: InstanceType<typeof SessionManager>, sessionId: string) {
  const runtime = manager as unknown as {
    sessions: Map<string, unknown>
    getOrCreateAgent(session: unknown): Promise<{
      onSpawnSession(request: { name: string; prompt: string }): Promise<{ sessionId: string }>
    }>
  }
  return runtime.getOrCreateAgent(runtime.sessions.get(sessionId))
}

const locked = 'locked'
const unlocked = 'unlocked'
const { sessions, workspace: privateSettings, tasks } = RPC_CHANNELS

it('persists private chat, spawned child and task privacy before the first announcement', async () => {
  const { workspace, manager, store, announcements, pushFilter, call, create, get } = harness('creation')
  await expect(create(locked, { name: 'Fixture label', isPrivate: true })).rejects.toMatchObject({ code: 'PRIVATE_LOCKED' })
  store.unlock(unlocked, workspace.id)
  await expect(create(unlocked, { isPrivate: true })).rejects.toThrow('not enabled')
  store.lock(unlocked, workspace.id)
  expect(announcements.size).toBe(0)
  expect(await call(unlocked, privateSettings.PRIVATE_ENABLE, workspace.id, '123456')).toEqual({ ok: true })
  expect(await call(unlocked, privateSettings.PRIVATE_UNLOCK, workspace.id, '123456')).toEqual({ ok: true })

  const parent = await create(unlocked, { name: 'Fixture private chat', isPrivate: true })
  expect(parent).toMatchObject({ isPrivate: true })
  await expect(create(locked, { parentSessionId: parent.id })).rejects.toMatchObject({ code: 'PRIVATE_LOCKED' })

  const agent = await startAgent(manager, parent.id)
  const send = mock(async () => {})
  manager.sendMessage = send
  const child = await agent.onSpawnSession({ name: 'Fixture child', prompt: 'Fixture first message' })
  expect(send).toHaveBeenCalledWith(child.sessionId, 'Fixture first message', undefined)
  const task = await getSessionScopedToolCallbacks(parent.id)!.createTaskFn!({
    title: 'Fixture private task', description: 'Fixture task goal',
  })
  for (const id of [parent.id, child.sessionId, task.orchestratorSessionId]) {
    expect(announcements.get(id)).toEqual({ runtimePrivate: true, storedPrivate: true })
    await expect(get(locked, id)).rejects.toMatchObject({ code: 'PRIVATE_LOCKED' })
    expect(await get(unlocked, id)).toMatchObject({ id, isPrivate: true })
  }
  const delta = { type: 'text_delta', sessionId: child.sessionId, delta: 'Fixture reply' }
  expect(pushFilter(sessions.EVENT, [delta], locked)).toBeNull()
  expect(pushFilter(sessions.EVENT, [delta], unlocked)).toEqual([delta])

  expect(task.taskLabelId).toMatch(/^task-task-/)
  expect(JSON.stringify(loadLabelConfig(workspace.rootPath))).not.toContain(task.slug)
  expect(await call(locked, tasks.LIST, workspace.id)).not.toContain(task.slug)
  expect(await call(unlocked, tasks.LIST, workspace.id)).toContain(task.slug)
  await expect(call(locked, tasks.GET, workspace.id, task.slug)).rejects.toMatchObject({ code: 'PRIVATE_LOCKED' })
  await expect(call(locked, tasks.GET_RESULTS, workspace.id, task.slug)).rejects.toMatchObject({ code: 'PRIVATE_LOCKED' })
  expect(await call(unlocked, tasks.GET, workspace.id, task.slug)).toMatchObject({ spec: { goal: 'Fixture task goal' } })
  const yamlPath = taskYamlPath(workspace.rootPath, task.slug)
  await expect(assertPathReadable({ clientId: locked }, yamlPath, manager, store)).rejects.toMatchObject({ code: 'PRIVATE_LOCKED' })
  await assertPathReadable({ clientId: unlocked }, yamlPath, manager, store)
  const directories = async (client: string) => (await call(client, RPC_CHANNELS.fs.LIST_DIRECTORY, join(workspace.rootPath, 'tasks')))
    .entries.map((entry: { name: string }) => entry.name)
  expect(await directories(locked)).not.toContain(task.slug)
  expect(await directories(unlocked)).toContain(task.slug)
  await expect(call(locked, tasks.RUN, workspace.id, { slug: task.slug })).rejects.toMatchObject({ code: 'PRIVATE_LOCKED' })
  const publicParent = await create(locked, { name: 'Fixture public chat' })
  await startAgent(manager, publicParent.id)
  const publicTask = await getSessionScopedToolCallbacks(publicParent.id)!.createTaskFn!({
    title: 'Fixture public task', description: 'Public task goal',
  })
  expect(await call(locked, tasks.GET, workspace.id, publicTask.slug)).toMatchObject({ spec: { goal: 'Public task goal' } })
  await manager.deleteSession(task.orchestratorSessionId)
  await expect(call(locked, tasks.GET, workspace.id, task.slug)).rejects.toMatchObject({ code: 'PRIVATE_LOCKED' })
  await manager.flushAllSessions()
})

it('moves the entire subtree in both directions and preflights release for a mixed family', async () => {
  const { workspace, manager, call, create, move, get } = harness('cascade')
  expect(await call(unlocked, privateSettings.PRIVATE_ENABLE, workspace.id, '123456')).toEqual({ ok: true })
  expect(await call(unlocked, privateSettings.PRIVATE_UNLOCK, workspace.id, '123456')).toEqual({ ok: true })
  const root = await create(locked, { name: 'Public parent' })
  const child = await create(locked, { parentSessionId: root.id })
  const grandchild = await create(unlocked, { parentSessionId: child.id, isPrivate: true })
  const sibling = await create(locked, { parentSessionId: root.id })
  const unrelated = await create(locked)
  const other = addWorkspace({ name: 'Other example', rootPath: join(configDir, 'other-workspace') })
  const foreign = await manager.createSession(other.id, { parentSessionId: root.id })
  const family = [root, child, grandchild, sibling]
  await expect(move(locked, root.id, false)).rejects.toMatchObject({ code: 'PRIVATE_LOCKED' })
  expect((await get(unlocked, grandchild.id)).isPrivate).toBe(true)
  const inFlight = manager.createSession(workspace.id, { parentSessionId: root.id, name: 'In-flight child' })
  await move(locked, root.id, true)
  family.push(await inFlight)
  for (const { id } of family) {
    await expect(get(locked, id)).rejects.toMatchObject({ code: 'PRIVATE_LOCKED' })
    expect(loadSession(workspace.rootPath, id)?.isPrivate).toBe(true)
  }
  expect((await get(locked, unrelated.id)).isPrivate).toBeUndefined()
  expect(manager.getSessionSnapshot(foreign.id)?.isPrivate).toBeUndefined()
  await move(unlocked, root.id, false)
  for (const { id } of family) {
    expect((await get(locked, id)).isPrivate).toBeUndefined()
    expect(loadSession(workspace.rootPath, id)?.isPrivate).toBeUndefined()
  }
})

for (const fail of [false, true]) {
  it(fail ? 'leaves no task artifacts after a deferred privacy write fails' : 'publishes a deferred task only after inheriting its source privacy', async () => {
    const { workspace, manager, announcements, call, create, move } = harness(fail ? 'deferred-failure' : 'deferred-success')
    expect(await call(unlocked, privateSettings.PRIVATE_ENABLE, workspace.id, '123456')).toEqual({ ok: true })
    expect(await call(unlocked, privateSettings.PRIVATE_UNLOCK, workspace.id, '123456')).toEqual({ ok: true })
    const parent = await create(locked)
    await startAgent(manager, parent.id)
    await manager.flushAllSessions()

    const reachedSave = Promise.withResolvers<string>()
    const resumeCreation = Promise.withResolvers<void>()
    const flush = sessionPersistenceQueue.flush.bind(sessionPersistenceQueue)
    const flushSpy = spyOn(sessionPersistenceQueue, 'flush').mockImplementationOnce(async id => {
      await flush(id)
      reachedSave.resolve(id)
      await resumeCreation.promise
    })
    const input = { title: 'Deferred fixture', description: 'Deferred fixture goal' }
    const slug = 'deferred-fixture'
    const yaml = taskYamlPath(workspace.rootPath, slug)
    const creating = getSessionScopedToolCallbacks(parent.id)!.createTaskFn!(input)
    const orchestrator = await reachedSave.promise
    const patch = sessionPersistenceQueue.patchHeader.bind(sessionPersistenceQueue)
    const patchSpy = spyOn(sessionPersistenceQueue, 'patchHeader').mockImplementation(async (root, id, fields) => {
      if (fail && id === orchestrator) throw new Error('Fixture privacy write failed')
      await patch(root, id, fields)
    })
    try {
      expect(existsSync(yaml)).toBe(false)
      await move(locked, parent.id, true)
      expect(existsSync(yaml)).toBe(false)
      expect(await call(locked, tasks.LIST, workspace.id)).not.toContain(slug)
      expect(announcements.has(orchestrator)).toBe(false)
      resumeCreation.resolve()
      if (fail) {
        await expect(creating).rejects.toThrow('Fixture privacy write failed')
        expect(existsSync(yaml)).toBe(false)
        expect(isTaskPrivate(workspace.rootPath, slug)).toBe(false)
        expect(announcements.has(orchestrator)).toBe(false)
        expect(manager.getSessionSnapshot(orchestrator)).toBeNull()
        expect(loadSession(workspace.rootPath, orchestrator)).toBeNull()
      } else {
        expect(await creating).toMatchObject({ slug, orchestratorSessionId: orchestrator })
        expect(announcements.get(orchestrator)).toEqual({ runtimePrivate: true, storedPrivate: true })
        await expect(call(locked, tasks.GET, workspace.id, slug)).rejects.toMatchObject({ code: 'PRIVATE_LOCKED' })
        expect(await call(unlocked, tasks.GET, workspace.id, slug)).toMatchObject({ spec: { goal: input.description } })
      }
    } finally {
      resumeCreation.resolve()
      await creating.catch(() => {})
      flushSpy.mockRestore()
      patchSpy.mockRestore()
      await manager.flushAllSessions()
    }
  })
}

it('enumerates marked task folders for agent tools, including markers without a session or spec', () => {
  const { workspace, manager } = harness('agent-folders')
  const other = addWorkspace({ name: 'Other tool workspace', rootPath: join(configDir, 'other-tool-workspace') })
  setTaskPrivate(workspace.rootPath, 'orphan-fixture', true)
  setTaskPrivate(other.rootPath, 'remote-fixture', true)
  const ownFolder = taskDir(workspace.rootPath, 'orphan-fixture')
  const otherFolder = taskDir(other.rootPath, 'remote-fixture')
  expect(manager.getPrivateTaskToolFolders()).toEqual(expect.arrayContaining([ownFolder, otherFolder]))
  expect(manager.getPrivateTaskToolFolders(workspace.id)).not.toContain(ownFolder)
  expect(manager.getPrivateTaskToolFolders(workspace.id)).toContain(otherFolder)
})
