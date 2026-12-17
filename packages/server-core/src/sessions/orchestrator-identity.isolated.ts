import { afterAll, expect, it, mock } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { HandlerDeps } from '../handlers/handler-deps'
import type { HandlerFn, RpcServer } from '../transport/types'

// The orchestrator's fixed identity on a real SessionManager: "<Project> · Orchestrator" on create,
// adopt and Start fresh; never auto-titled (first prompt, regenerate, drift refresh); no rename in
// orchestration mode; lossless mode switch; the load-time fix-up; projects:getState.
// Isolated so the workspace and config live in a throwaway directory.

const configDir = mkdtempSync(join(tmpdir(), 'orchestrator-identity-'))
process.env.CRAFT_CONFIG_DIR = configDir
afterAll(() => { rmSync(configDir, { recursive: true, force: true }) })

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
const { loadProject, updateProject, writeProjectState } = await import('@craft-agent/shared/projects')
const { loadSession: loadStoredSession } = await import('@craft-agent/shared/sessions')
const { SessionManager, setSessionPlatform } = await import('./SessionManager')
const { registerProjectsHandlers } = await import('../handlers/rpc/projects')
const { ORCHESTRATOR_NAME_FIXED_ERROR } = await import('./orchestration')

saveConfig({ workspaces: [], activeWorkspaceId: null, activeSessionId: null })
const logger = { info() {}, warn() {}, error() {}, debug() {} }
const platform = { logger, appRootPath: configDir, resourcesPath: configDir, isPackaged: false }
setSessionPlatform(platform as Parameters<typeof setSessionPlatform>[0])

type Managed = ReturnType<typeof import('./SessionManager').createManagedSession>
type Runtime = {
  sessions: Map<string, Managed>
  generateTitle(managed: Managed, message: string): Promise<void>
  refreshTitleIfDrifted(managed: Managed): Promise<void>
}

function harness(name: string) {
  const workspace = addWorkspace({ name, rootPath: join(configDir, name) })
  const manager = new SessionManager()
  manager.waitForSessionsLoaded = async () => {}
  ;(manager as unknown as { decisionFeatureActive: () => boolean }).decisionFeatureActive = () => false
  const handlers = new Map<string, HandlerFn>()
  const server = {
    handle(channel: string, handler: HandlerFn) { handlers.set(channel, handler) },
    push() {},
  } as unknown as RpcServer
  const events: Array<{ channel: string; args: unknown[] }> = []
  manager.setEventSink(((channel: string, _target: unknown, ...args: unknown[]) => { events.push({ channel, args }) }) as never)
  registerProjectsHandlers(server, { sessionManager: manager, platform } as unknown as HandlerDeps)
  const call = (channel: string, ...args: unknown[]) =>
    handlers.get(channel)!({ clientId: 'c', workspaceId: workspace.id, webContentsId: null }, ...args)
  const runtime = manager as unknown as Runtime
  // A title agent that counts its calls: the exemption means it must never be asked about an orchestrator
  const agent = {
    generateTitle: mock(async () => 'AI title'),
    regenerateTitle: mock(async () => 'AI title'),
    destroy: () => {},
  }
  const give = (id: string) => { (runtime.sessions.get(id) as unknown as { agent: unknown }).agent = agent }
  return { workspace, manager, call, runtime, agent, give }
}

const { projects } = RPC_CHANNELS

async function enter(h: ReturnType<typeof harness>, projectName: string) {
  const project = await h.call(projects.CREATE, h.workspace.id, { name: projectName, workingDirectory: configDir })
  const entered = await h.call(projects.SET_MODE, h.workspace.id, project.slug, 'orchestration')
  return { project, orchestratorId: entered.orchestratorSessionId as string }
}

it('creates the orchestrator with the fixed name, also for Start fresh, and persists it', async () => {
  const h = harness('create')
  const { project, orchestratorId } = await enter(h, 'Atlas')
  expect(h.runtime.sessions.get(orchestratorId)!.name).toBe('Atlas · Orchestrator')
  await h.manager.flushAllSessions()
  expect(loadStoredSession(h.workspace.rootPath, orchestratorId)!.name).toBe('Atlas · Orchestrator')

  // Start fresh: archive the current orchestrator, enter orchestration again
  await h.manager.archiveSession(orchestratorId)
  const again = await h.call(projects.SET_MODE, h.workspace.id, project.slug, 'orchestration')
  expect(again.orchestratorSessionId).not.toBe(orchestratorId)
  expect(h.runtime.sessions.get(again.orchestratorSessionId)!.name).toBe('Atlas · Orchestrator')
})

it('is never auto-titled: no AI title, no regenerate, no drift refresh', async () => {
  const h = harness('title')
  const { orchestratorId } = await enter(h, 'Atlas')
  h.give(orchestratorId)
  const managed = h.runtime.sessions.get(orchestratorId)!
  managed.messages = [{ id: 'u1', role: 'user', content: 'Plan the release', timestamp: 1 }]

  await h.runtime.generateTitle(managed, 'Plan the release')
  expect(h.agent.generateTitle).not.toHaveBeenCalled()
  expect(managed.name).toBe('Atlas · Orchestrator')

  await expect(h.manager.refreshTitle(orchestratorId)).resolves.toEqual({ success: false, error: ORCHESTRATOR_NAME_FIXED_ERROR })
  expect(h.agent.regenerateTitle).not.toHaveBeenCalled()
  expect(managed.name).toBe('Atlas · Orchestrator')

  // an automatic-looking name would qualify for a drift refresh on any other session
  managed.autoTitle = managed.name
  await h.runtime.refreshTitleIfDrifted(managed)
  expect(h.agent.regenerateTitle).not.toHaveBeenCalled()
})

it('the first prompt does not name the orchestrator (an unnamed one gets its fixed name instead)', async () => {
  const h = harness('firstprompt')
  const { orchestratorId } = await enter(h, 'Atlas')
  const managed = h.runtime.sessions.get(orchestratorId)!
  h.give(orchestratorId)
  // the legacy shape that made the first prompt win: no name when the first message arrives
  managed.name = undefined
  await h.manager.sendMessage(orchestratorId, 'Please summarise the whole backlog and plan the next release').catch(() => {})
  expect(managed.name as string | undefined).toBe('Atlas · Orchestrator')
  expect(managed.autoTitle).toBeUndefined()
  expect(h.agent.generateTitle).not.toHaveBeenCalled()
  await h.manager.flushAllSessions()
})

it('a non-orchestrator session still auto-titles', async () => {
  const h = harness('normal')
  const { project } = await enter(h, 'Atlas')
  const session = await h.manager.createSession(h.workspace.id, { projectId: project.id, name: undefined })
  h.give(session.id)
  const managed = h.runtime.sessions.get(session.id)!
  expect(managed.name).toBeFalsy()
  await h.manager.sendMessage(session.id, 'Fix the flaky login test').catch(() => {})
  expect(managed.name).toBeTruthy()
  expect(managed.name).not.toContain('Orchestrator')
  await h.runtime.generateTitle(managed, 'Fix the flaky login test')
  expect(h.agent.generateTitle).toHaveBeenCalled()
  expect(managed.name).toBe('AI title')
  await expect(h.manager.refreshTitle(session.id)).resolves.toMatchObject({ success: true })
  await h.manager.flushAllSessions()
})

it('rename: refused in orchestration mode, allowed in standard mode, and auto-titling never overwrites it', async () => {
  const h = harness('rename')
  const { project, orchestratorId } = await enter(h, 'Atlas')
  const managed = h.runtime.sessions.get(orchestratorId)!
  h.give(orchestratorId)
  await expect(h.manager.renameSession(orchestratorId, 'Mine')).rejects.toThrow(/fixed/)
  expect(managed.name).toBe('Atlas · Orchestrator')

  // Mode switch is lossless: same session, same name, same messages
  managed.messages = [{ id: 'u1', role: 'user', content: 'Plan the release', timestamp: 1 }]
  const left = await h.call(projects.SET_MODE, h.workspace.id, project.slug, 'standard')
  expect(left.orchestratorSessionId).toBe(orchestratorId)
  expect(managed.name).toBe('Atlas · Orchestrator')
  expect(managed.messages).toHaveLength(1)

  // Standard mode: a normal session. It renames, and the rename is not auto-titled away
  await h.manager.renameSession(orchestratorId, 'Release planning')
  expect(managed.name).toBe('Release planning')
  await h.manager.sendMessage(orchestratorId, 'another message').catch(() => {})
  await h.runtime.refreshTitleIfDrifted(managed)
  expect(managed.name).toBe('Release planning')
  expect(h.agent.regenerateTitle).not.toHaveBeenCalled()

  // Back to orchestration: the fixed identity is restored (same session, nothing recreated)
  const back = await h.call(projects.SET_MODE, h.workspace.id, project.slug, 'orchestration')
  expect(back.orchestratorSessionId).toBe(orchestratorId)
  expect(managed.name).toBe('Atlas · Orchestrator')
  expect([...h.runtime.sessions.values()].filter(s => s.projectId === project.id)).toHaveLength(1)
  await h.manager.flushAllSessions()
})

it('a project rename carries over; nothing else is renamed', async () => {
  const h = harness('projectrename')
  const { project, orchestratorId } = await enter(h, 'Atlas')
  const other = await h.manager.createSession(h.workspace.id, { projectId: project.id, name: 'Atlas notes' })
  await h.call(projects.UPDATE, h.workspace.id, project.slug, { name: 'Atlas Prime' })
  expect(h.runtime.sessions.get(orchestratorId)!.name).toBe('Atlas Prime · Orchestrator')
  expect(h.runtime.sessions.get(other.id)!.name).toBe('Atlas notes')
  // an update that isn't a rename writes no name
  const before = h.runtime.sessions.get(orchestratorId)!.name
  await h.call(projects.UPDATE, h.workspace.id, project.slug, { description: 'x' })
  expect(h.runtime.sessions.get(orchestratorId)!.name).toBe(before)
})

it('fixes an orchestrator that was named from its first prompt, once, at load', async () => {
  const h = harness('fixup')
  const { orchestratorId } = await enter(h, 'Atlas')
  const plain = await h.manager.createSession(h.workspace.id, { name: 'Please summarise the backlog' })
  const managed = h.runtime.sessions.get(orchestratorId)!
  // legacy state on disk: a prompt-derived, automatic name
  managed.name = 'Please summarise the backlog and plan the rele…'
  managed.autoTitle = managed.name
  ;(h.manager as unknown as { persistSession(m: unknown): void }).persistSession(managed)
  await h.manager.flushAllSessions()
  expect(loadStoredSession(h.workspace.rootPath, orchestratorId)!.name).toContain('Please summarise')

  // A fresh server start reads the legacy name from disk and fixes it (the real load path)
  const restarted = new SessionManager()
  await (restarted as unknown as { loadSessionsFromDiskAsync(): Promise<void> }).loadSessionsFromDiskAsync()
  const reloaded = (restarted as unknown as Runtime).sessions.get(orchestratorId)!
  expect(reloaded.name).toBe('Atlas · Orchestrator')
  expect((restarted as unknown as Runtime).sessions.get(plain.id)!.name).toBe('Please summarise the backlog')
  await restarted.flushAllSessions()
  expect(loadStoredSession(h.workspace.rootPath, orchestratorId)!.name).toBe('Atlas · Orchestrator')
  // and a second start changes nothing
  const again = new SessionManager()
  await (again as unknown as { loadSessionsFromDiskAsync(): Promise<void> }).loadSessionsFromDiskAsync()
  expect(again.syncOrchestratorNames(h.workspace.id)).toEqual([])

  // The running manager still holds the legacy name in memory: its sync fixes that too
  expect(h.manager.syncOrchestratorNames(h.workspace.id)).toEqual([orchestratorId])
  expect(managed.name).toBe('Atlas · Orchestrator')
  expect(managed.autoTitle).toBeUndefined()
  await h.manager.flushAllSessions()
  expect(loadStoredSession(h.workspace.rootPath, orchestratorId)!.name).toBe('Atlas · Orchestrator')
  // idempotent, and no other session touched
  expect(h.manager.syncOrchestratorNames(h.workspace.id)).toEqual([])
  expect(h.runtime.sessions.get(plain.id)!.name).toBe('Please summarise the backlog')

  // standard mode: the former orchestrator is a normal session and keeps whatever name it has
  await h.call(projects.SET_MODE, h.workspace.id, loadProject(h.workspace.rootPath, 'atlas')!.config.slug, 'standard')
  managed.name = 'Kept'
  expect(h.manager.syncOrchestratorNames(h.workspace.id)).toEqual([])
  expect(managed.name).toBe('Kept')
})

it('a private session is never an orchestrator, so it keeps normal naming (S9)', async () => {
  const h = harness('private')
  const { project, orchestratorId } = await enter(h, 'Atlas')
  const orchestrator = h.runtime.sessions.get(orchestratorId)!
  // Even if config named it, a private session is not an orchestrator (the project would carry private context)
  orchestrator.isPrivate = true
  orchestrator.name = 'Private chat'
  expect(h.manager.syncOrchestratorNames(h.workspace.id)).toEqual([])
  expect(orchestrator.name).toBe('Private chat')
  await h.manager.renameSession(orchestratorId, 'Still renamable')
  expect(orchestrator.name).toBe('Still renamable')
  expect(loadProject(h.workspace.rootPath, project.slug)!.config.orchestratorSessionId).toBe(orchestratorId)
})

it('projects:getState returns the ledger from the project folder, or null', async () => {
  const h = harness('getstate')
  const { project } = await enter(h, 'Atlas')
  await expect(h.call(projects.GET_STATE, h.workspace.id, project.slug)).resolves.toEqual({ markdown: null })
  const loaded = loadProject(h.workspace.rootPath, project.slug)!
  writeProjectState(loaded.folderPath, '# State\n\nShipping the thing.\n')
  const byId = await h.call(projects.GET_STATE, h.workspace.id, project.id) as { markdown: string }
  expect(byId.markdown).toContain('Shipping the thing.')
  expect((await h.call(projects.GET_STATE, h.workspace.id, project.slug) as { markdown: string }).markdown).toBe(byId.markdown)
  // unknown project / workspace / junk id: null, never a path read
  await expect(h.call(projects.GET_STATE, h.workspace.id, 'nope')).resolves.toEqual({ markdown: null })
  await expect(h.call(projects.GET_STATE, h.workspace.id, '../../etc')).resolves.toEqual({ markdown: null })
  await expect(h.call(projects.GET_STATE, h.workspace.id, 42)).resolves.toEqual({ markdown: null })
  await expect(h.call(projects.GET_STATE, 'no-such-workspace', project.slug)).resolves.toEqual({ markdown: null })
})
