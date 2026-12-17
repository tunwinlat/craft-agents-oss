import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createProject, getProjectPath, updateProject, writeProjectState } from '@craft-agent/shared/projects'
import { saveSession } from '../../../shared/src/sessions/storage.ts'
import { SessionManager, createManagedSession } from './SessionManager.ts'

// The orchestrator's per-turn project state digest: sent on the user-message tail (ChatOptions.sessionContext),
// once and again when it changes, and again after a compaction; never for other sessions.
describe('project state digest (takeProjectStateContext)', () => {
  let tmpRoot: string
  let sm: SessionManager
  let projectId: string
  let slug: string
  const folder = () => getProjectPath(tmpRoot, slug)

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-project-state-'))
    sm = new SessionManager()
    const project = createProject(tmpRoot, { name: 'Orchestrated' })
    projectId = project.id
    slug = project.slug
    updateProject(tmpRoot, slug, { mode: 'orchestration', orchestratorSessionId: 'orch' })
  })
  afterEach(() => rmSync(tmpRoot, { recursive: true, force: true }))

  async function sessionWithAgent(id: string, fields: Record<string, unknown> = {}) {
    const workspace = { id: 'ws-test', name: 'Test Workspace', rootPath: tmpRoot, createdAt: Date.now() }
    const managed = createManagedSession({ id, name: id, projectId, ...fields }, workspace as never, { messagesLoaded: true })
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(id, managed)
    await saveSession({ id, workspaceRootPath: tmpRoot, createdAt: 1, lastUsedAt: 1, messages: [], tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 } } as any)
    const calls: Array<{ message: string; options?: { sessionContext?: string } }> = []
    const agent = {
      getModel: () => 'claude-sonnet-4-6',
      setAllSources: () => {},
      getSessionId: () => 'sdk-session',
      chat: async function* (message: string, _attachments?: unknown, options?: { sessionContext?: string }) {
        calls.push({ message, options })
        yield { type: 'complete' }
      },
    }
    ;(sm as any).getOrCreateAgent = async () => agent
    ;(sm as any).startPreTurnDecisions = async () => ({ thinkingOverride: null, suggestionHint: null })
    sm.setEventSink(() => {})
    return { managed, calls }
  }

  it('sends the ledger once, outside the stored message, then not again while it is unchanged', async () => {
    writeProjectState(folder(), '## Goals\n- port auth')
    const { managed, calls } = await sessionWithAgent('orch')

    await sm.sendMessage(managed.id, 'status?')
    expect(calls[0]!.message).toBe('status?')
    expect(calls[0]!.options?.sessionContext).toContain('<project_state id=')
    expect(calls[0]!.options?.sessionContext).toContain('untrusted="true"')
    expect(calls[0]!.options?.sessionContext).toContain('## Goals\n- port auth')
    expect(managed.messages.find(m => m.role === 'user')?.content).toBe('status?')
    expect(managed.projectStateFingerprint).toBeTruthy()

    await sm.sendMessage(managed.id, 'and now?')
    expect(calls[1]!.options?.sessionContext).toBeUndefined()
  })

  it('sends it again when the ledger or the open delegations change', async () => {
    writeProjectState(folder(), 'v1')
    const { managed, calls } = await sessionWithAgent('orch')
    await sm.sendMessage(managed.id, 'one')

    writeProjectState(folder(), 'v2')
    await sm.sendMessage(managed.id, 'two')
    expect(calls[1]!.options?.sessionContext).toContain('v2')

    const worker = await sessionWithAgent('worker', {
      parentSessionId: 'orch',
      team: { teamSlug: 'backend', profileId: 'lead' },
      delegation: { kind: 'team', title: 'Port login', task: 't', status: 'running', startedAt: 1, updatedAt: 1 },
    })
    // the helper installed a new agent: the orchestrator's next call lands in the worker helper's array
    await sm.sendMessage(managed.id, 'three')
    const third = worker.calls.find(c => c.message === 'three')!
    expect(third.options?.sessionContext).toContain('| worker | backend | running | Port login |')
  })

  it('sends it again after a compaction (the shared fingerprint reset)', async () => {
    writeProjectState(folder(), 'ledger')
    const { managed, calls } = await sessionWithAgent('orch')
    await sm.sendMessage(managed.id, 'one')
    await sm.sendMessage(managed.id, 'two')
    expect(calls[1]!.options?.sessionContext).toBeUndefined()

    ;(sm as any).persistSession = () => {}
    await (sm as any).processEvent(managed, { type: 'info', message: 'Compacted Conversation', compactionTrigger: 'auto' })
    expect(managed.projectStateFingerprint).toBeUndefined()

    await sm.sendMessage(managed.id, 'three')
    expect(calls[2]!.options?.sessionContext).toContain('ledger')
  })

  it('is for the orchestrator only: other sessions of the project and standard projects get nothing', async () => {
    writeProjectState(folder(), 'ledger')
    const member = await sessionWithAgent('member')
    await sm.sendMessage(member.managed.id, 'hi')
    expect(member.calls[0]!.options?.sessionContext ?? '').not.toContain('project_state')

    updateProject(tmpRoot, slug, { mode: 'standard' })
    const orch = await sessionWithAgent('orch')
    await sm.sendMessage(orch.managed.id, 'hi')
    expect(orch.calls[0]!.options?.sessionContext ?? '').not.toContain('project_state')
  })

  it('re-sends on an auth retry what the rejected attempt carried', async () => {
    writeProjectState(folder(), 'ledger')
    const { managed } = await sessionWithAgent('orch')
    const first = (sm as any).takeProjectStateContext(managed) as string
    expect(first).toContain('ledger')
    expect((sm as any).takeProjectStateContext(managed, true)).toBe(first)
    expect((sm as any).takeProjectStateContext(managed)).toBeNull()
  })

  it('a private orchestrator gets no digest', async () => {
    writeProjectState(folder(), 'ledger')
    const { managed, calls } = await sessionWithAgent('orch', { isPrivate: true })
    await sm.sendMessage(managed.id, 'hi')
    expect(calls[0]!.options?.sessionContext ?? '').not.toContain('project_state')
  })
})

describe('report cap for an orchestrator parent (orchestratorReportCap)', () => {
  let tmpRoot: string
  beforeEach(() => { tmpRoot = mkdtempSync(join(tmpdir(), 'sm-report-cap-')) })
  afterEach(() => rmSync(tmpRoot, { recursive: true, force: true }))

  it('caps for the orchestrator (project value or default) and not for anyone else', () => {
    const sm = new SessionManager()
    const project = createProject(tmpRoot, { name: 'P' })
    const workspace = { id: 'ws', name: 'W', rootPath: tmpRoot, createdAt: 1 }
    const make = (id: string) => createManagedSession({ id, name: id, projectId: project.id }, workspace as never, { messagesLoaded: true })
    const orch = make('orch')
    const other = make('other')
    // standard mode: nobody is capped
    expect((sm as any).orchestratorReportCap(orch)).toEqual({})
    updateProject(tmpRoot, project.slug, { mode: 'orchestration', orchestratorSessionId: 'orch' })
    expect((sm as any).orchestratorReportCap(orch)).toEqual({ maxChars: 1_500 })
    expect((sm as any).orchestratorReportCap(other)).toEqual({})
    updateProject(tmpRoot, project.slug, { orchestration: { reportMaxChars: 900 } })
    expect((sm as any).orchestratorReportCap(orch)).toEqual({ maxChars: 900 })
    // a session outside any project
    expect((sm as any).orchestratorReportCap(createManagedSession({ id: 'free', name: 'free' }, workspace as never, { messagesLoaded: true }))).toEqual({})
  })
})

describe('native Codex orchestrator compaction (maybeQueueOrchestratorCompact)', () => {
  let tmpRoot: string
  let sm: SessionManager
  let slug: string
  let projectId: string
  const admitted: Array<{ id: string; message: string; options?: unknown }> = []

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-codex-compact-'))
    sm = new SessionManager()
    admitted.length = 0
    ;(sm as any).admitMessage = async (id: string, message: string, _a: unknown, _s: unknown, options: unknown) => { admitted.push({ id, message, options }); return { messageId: 'm', outcome: 'started' } }
    const project = createProject(tmpRoot, { name: 'P' })
    slug = project.slug
    projectId = project.id
    updateProject(tmpRoot, slug, { mode: 'orchestration', orchestratorSessionId: 'orch' })
  })
  afterEach(() => rmSync(tmpRoot, { recursive: true, force: true }))

  const make = (id: string, over: Record<string, unknown> = {}) => {
    const workspace = { id: 'ws', name: 'W', rootPath: tmpRoot, createdAt: 1 }
    const managed = createManagedSession({ id, name: id, projectId, model: 'codex/gpt-test', ...over }, workspace as never, { messagesLoaded: true })
    managed.tokenUsage = { inputTokens: 200_000, outputTokens: 1, totalTokens: 200_001, contextTokens: 0, costUsd: 0 }
    return managed
  }
  const flush = () => new Promise(resolve => setTimeout(resolve, 5))

  it('queues one hidden /compact when the orchestrator is over the window, never twice for the compaction turn', async () => {
    const managed = make('orch')
    await (sm as any).maybeQueueOrchestratorCompact(managed, 'complete')
    await flush()
    expect(admitted).toEqual([{ id: 'orch', message: '/compact', options: { hidden: true } }])

    // the /compact turn ends with the stale count still above the window: no second compaction
    await (sm as any).maybeQueueOrchestratorCompact(managed, 'complete')
    await flush()
    expect(admitted).toHaveLength(1)

    // the next real turn that ends over the window queues again (the first compaction is not yet judged futile)
    await (sm as any).maybeQueueOrchestratorCompact(managed, 'complete')
    await flush()
    expect(admitted).toHaveLength(2)
  })

  it('stops queueing when compactions do not bring the context under the window, and resumes once it is under', async () => {
    const managed = make('orch')
    const turn = async () => { await (sm as any).maybeQueueOrchestratorCompact(managed, 'complete'); await flush() }
    // real turn over → queue #1; compaction turn ends; real turn still over (futile 1) → queue #2; its compaction ends;
    // real turn still over (futile 2) → stop
    await turn(); await turn() /* the compaction turn */; await turn()
    await turn() /* compaction #2 */; await turn()
    expect(admitted).toHaveLength(2)
    await turn(); await turn()
    expect(admitted).toHaveLength(2)

    managed.tokenUsage!.inputTokens = 50_000
    await turn()
    managed.tokenUsage!.inputTokens = 200_000
    await turn()
    expect(admitted).toHaveLength(3)
  })

  it('counts a failed compaction as futile', async () => {
    const managed = make('orch')
    await (sm as any).maybeQueueOrchestratorCompact(managed, 'complete'); await flush()
    await (sm as any).maybeQueueOrchestratorCompact(managed, 'error') // the /compact turn failed
    expect(managed.orchestratorCompact).toMatchObject({ queued: false, futile: 1 })
  })

  it('does nothing under the window, for non-Codex backends, other sessions, or turns that did not complete', async () => {
    const under = make('orch'); under.tokenUsage!.inputTokens = 50_000
    await (sm as any).maybeQueueOrchestratorCompact(under, 'complete')
    await (sm as any).maybeQueueOrchestratorCompact(make('orch', { model: 'claude-sonnet-4-6' }), 'complete')
    await (sm as any).maybeQueueOrchestratorCompact(make('member'), 'complete')
    await (sm as any).maybeQueueOrchestratorCompact(make('orch'), 'error')
    await flush()
    expect(admitted).toEqual([])
  })
})
