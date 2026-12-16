import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PiAgent, APPROVAL_FREE_PROXY_TOOLS } from '../pi-agent.ts'
import { cleanupModeState, initializeModeState } from '../mode-manager.ts'
import type { BackendConfig } from '../backend/types.ts'

// #121: a tool_execute_request only runs a call the pre-tool-use pipeline allowed. The pipeline
// (protected reads, permission mode, Ask prompt, modify, PreToolUse automation) runs first for every
// call, including the parallel call_llm calls the subprocess starts on message_end.

const SESSION = 'pi-exec-guard-session'
const CALL_LLM = 'mcp__session__call_llm'
const SESSION_TOOL = 'mcp__session__config_validate'

let root: string
let configDir: string
let secret: string
let savedConfigDir: string | undefined

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'pi-exec-guard-'))
  configDir = join(root, 'config')
  mkdirSync(configDir, { recursive: true })
  // Synthetic protected file: top-level config-dir entries are protected (protected-paths.ts).
  secret = join(configDir, 'credentials.enc')
  writeFileSync(secret, 'not-a-real-secret')
  savedConfigDir = process.env.CRAFT_CONFIG_DIR
  process.env.CRAFT_CONFIG_DIR = configDir
})

afterEach(() => {
  cleanupModeState(SESSION)
  if (savedConfigDir === undefined) delete process.env.CRAFT_CONFIG_DIR
  else process.env.CRAFT_CONFIG_DIR = savedConfigDir
  rmSync(root, { recursive: true, force: true })
})

function createAgent() {
  const workspaceRootPath = join(root, 'workspace')
  mkdirSync(workspaceRootPath, { recursive: true })
  const agent = new PiAgent({
    provider: 'pi',
    workspace: { id: 'ws-test', name: 'Test Workspace', rootPath: workspaceRootPath },
    session: { id: SESSION, workspaceRootPath, createdAt: Date.now(), lastUsedAt: Date.now(), workingDirectory: root },
    isHeadless: true,
  } as unknown as BackendConfig)
  // One ordered log of what the agent did: PreToolUse automation events, protocol messages, routed calls.
  const log: Array<Record<string, unknown>> = []
  ;(agent as any).send = (message: Record<string, unknown>) => { log.push({ kind: 'send', ...message }) }
  ;(agent as any).emitAutomationEvent = async (name: string, payload: Record<string, unknown>) => { log.push({ kind: 'automation', name, payload }) }
  const routed: Array<{ toolName: string; args: Record<string, unknown>; intent?: string }> = []
  ;(agent as any).routeToolCall = async (toolName: string, args: Record<string, unknown>, intent?: string) => {
    routed.push({ toolName, args, intent })
    log.push({ kind: 'routed', toolName })
    return { content: 'ok', isError: false }
  }
  return { agent, log, routed }
}

const preToolUse = (agent: PiAgent, toolCallId: string | undefined, input: Record<string, unknown>, toolName = CALL_LLM) =>
  (agent as any).handlePreToolUseRequest({ requestId: `ptu-${toolCallId}`, toolName, toolCallId, input }) as Promise<void>

const execute = (agent: PiAgent, toolCallId: string | undefined, args: Record<string, unknown>, toolName = CALL_LLM) =>
  (agent as any).handleToolExecuteRequest({ requestId: `exec-${toolCallId}`, toolName, toolCallId, args }) as Promise<void>

const responses = (log: Array<Record<string, unknown>>, type: string) => log.filter(m => m.kind === 'send' && m.type === type)

describe('PiAgent handleToolExecuteRequest approval guard (#121)', () => {
  it('rejects a request that has no recorded pre-tool-use approval, and routes nothing', async () => {
    initializeModeState(SESSION, 'allow-all')
    const { agent, log, routed } = createAgent()
    await execute(agent, 'call-1', { prompt: 'hi' })
    expect(routed).toHaveLength(0)
    const [response] = responses(log, 'tool_execute_response') as any[]
    expect(response.requestId).toBe('exec-call-1')
    expect(response.result.isError).toBe(true)
    expect(response.result.content).toContain('no recorded permission approval')
    agent.destroy()
  })

  it('rejects a request without a toolCallId even when other calls were approved', async () => {
    initializeModeState(SESSION, 'allow-all')
    const { agent, routed, log } = createAgent()
    await preToolUse(agent, 'call-1', { prompt: 'hi' })
    await execute(agent, undefined, { prompt: 'hi' })
    expect(routed).toHaveLength(0)
    expect(responses(log, 'tool_execute_response')).toHaveLength(1)
    agent.destroy()
  })

  it('runs an approved call once: the approval is one-shot', async () => {
    initializeModeState(SESSION, 'allow-all')
    const { agent, routed, log } = createAgent()
    await preToolUse(agent, 'call-1', { prompt: 'hi' })
    await execute(agent, 'call-1', { prompt: 'hi' })
    expect(routed).toEqual([{ toolName: CALL_LLM, args: { prompt: 'hi' }, intent: undefined }])
    await execute(agent, 'call-1', { prompt: 'hi' })
    expect(routed).toHaveLength(1)
    const results = (responses(log, 'tool_execute_response') as any[]).map(r => r.result.isError)
    expect(results).toEqual([false, true])
    agent.destroy()
  })

  it('does not run an approval granted to a different tool or a different call id', async () => {
    initializeModeState(SESSION, 'allow-all')
    const { agent, routed } = createAgent()
    await preToolUse(agent, 'call-1', { prompt: 'hi' })
    await execute(agent, 'call-2', { prompt: 'hi' })
    await execute(agent, 'call-1', { prompt: 'hi' }, 'mcp__session__spawn_session')
    expect(routed).toHaveLength(0)
    await execute(agent, 'call-1', { prompt: 'hi' })
    expect(routed).toHaveLength(1)
    agent.destroy()
  })

  it('a later block for the same call revokes an earlier allow', async () => {
    initializeModeState(SESSION, 'allow-all')
    const { agent, routed } = createAgent()
    await preToolUse(agent, 'call-1', { prompt: 'hi' })
    initializeModeState(SESSION, 'safe')
    await preToolUse(agent, 'call-1', { prompt: 'hi', attachments: [secret] })
    await execute(agent, 'call-1', { prompt: 'hi', attachments: [secret] })
    expect(routed).toHaveLength(0)
    agent.destroy()
  })

  it('Explore: a protected attachment is blocked, never approved, never executed', async () => {
    initializeModeState(SESSION, 'safe')
    const { agent, routed, log } = createAgent()
    await preToolUse(agent, 'call-protected', { prompt: 'summarize', attachments: [secret] })
    expect(responses(log, 'pre_tool_use_response').at(-1)).toMatchObject({ action: 'block' })
    await execute(agent, 'call-protected', { prompt: 'summarize', attachments: [secret] })
    expect(routed).toHaveLength(0)
    agent.destroy()
  })

  it('Ask: a protected attachment waits for the user, and a deny leaves it unexecutable', async () => {
    initializeModeState(SESSION, 'ask')
    const { agent, routed, log } = createAgent()
    const prompts: Array<{ requestId: string }> = []
    agent.onPermissionRequest = (request) => { prompts.push(request) }
    const pending = preToolUse(agent, 'call-protected', { prompt: 'summarize', attachments: [secret] })
    await Bun.sleep(5)
    expect(prompts).toHaveLength(1)
    expect(responses(log, 'pre_tool_use_response')).toHaveLength(0)
    // Nothing approved yet: a request now is refused.
    await execute(agent, 'call-protected', { prompt: 'summarize', attachments: [secret] })
    expect(routed).toHaveLength(0)
    agent.respondToPermission(prompts[0]!.requestId, false, false)
    await pending
    expect(responses(log, 'pre_tool_use_response').at(-1)).toMatchObject({ action: 'block', reason: 'Permission denied by user.' })
    await execute(agent, 'call-protected', { prompt: 'summarize', attachments: [secret] })
    expect(routed).toHaveLength(0)
    agent.destroy()
  })

  it('Ask: once the user approves, the call executes', async () => {
    initializeModeState(SESSION, 'ask')
    const { agent, routed } = createAgent()
    const prompts: Array<{ requestId: string }> = []
    agent.onPermissionRequest = (request) => { prompts.push(request) }
    const pending = preToolUse(agent, 'call-protected', { prompt: 'summarize', attachments: [secret] })
    await Bun.sleep(5)
    agent.respondToPermission(prompts[0]!.requestId, true, false)
    await pending
    await execute(agent, 'call-protected', { prompt: 'summarize', attachments: [secret] })
    expect(routed).toHaveLength(1)
    agent.destroy()
  })

  it('captures the intent and fires the PreToolUse automation event before the call executes', async () => {
    initializeModeState(SESSION, 'allow-all')
    const { agent, routed, log } = createAgent()
    await preToolUse(agent, 'call-1', { prompt: 'hi', _intent: 'Summarize the notes' })
    await execute(agent, 'call-1', { prompt: 'hi' })
    const order = log.map(m => (m.kind === 'automation' ? `automation:${m.name}` : m.kind === 'routed' ? 'routed' : String(m.type)))
    expect(order).toEqual(['automation:PreToolUse', 'pre_tool_use_response', 'routed', 'tool_execute_response'])
    expect(routed[0]!.intent).toBe('Summarize the notes')
    agent.destroy()
  })

  it('keeps the intent from the first approval when the second one carries stripped input', async () => {
    initializeModeState(SESSION, 'allow-all')
    const { agent, routed } = createAgent()
    await preToolUse(agent, 'call-1', { prompt: 'hi', _intent: 'Summarize the notes' })
    await preToolUse(agent, 'call-1', { prompt: 'hi' })
    await execute(agent, 'call-1', { prompt: 'hi' })
    expect(routed[0]!.intent).toBe('Summarize the notes')
    agent.destroy()
  })

  // M8: the `modify` outcome must approve the call too. call_llm / spawn_session are intercepted (always
  // `allow`), so a proxy tool whose _intent metadata gets stripped is what yields `modify`.
  it('a modify decision approves the call: the following request is routed', async () => {
    initializeModeState(SESSION, 'allow-all')
    const { agent, routed, log } = createAgent()
    await preToolUse(agent, 'call-1', { target: 'all', _intent: 'Validate the config' }, SESSION_TOOL)
    expect(responses(log, 'pre_tool_use_response').at(-1)).toMatchObject({ action: 'modify', input: { target: 'all' } })
    await execute(agent, 'call-1', { target: 'all' }, SESSION_TOOL)
    expect(routed).toHaveLength(1)
    expect(routed[0]).toMatchObject({ toolName: SESSION_TOOL, args: { target: 'all' } })
    // Approval is bound to the tool: another tool with the same id is still refused.
    await execute(agent, 'call-1', { target: 'all' }, CALL_LLM)
    expect(routed).toHaveLength(1)
    agent.destroy()
  })

  it('Ask: an approval that comes with a modified input approves the call', async () => {
    initializeModeState(SESSION, 'ask')
    const { agent, routed, log } = createAgent()
    const prompts: Array<{ requestId: string }> = []
    agent.onPermissionRequest = (request) => { prompts.push(request) }
    const pending = preToolUse(agent, 'call-1', { command: 'touch /tmp/x', _intent: 'Create a marker' }, 'Bash')
    await Bun.sleep(5)
    expect(prompts).toHaveLength(1)
    await execute(agent, 'call-1', { command: 'touch /tmp/x' }, 'Bash')
    expect(routed).toHaveLength(0)
    agent.respondToPermission(prompts[0]!.requestId, true, false)
    await pending
    expect(responses(log, 'pre_tool_use_response').at(-1)).toMatchObject({ action: 'modify', input: { command: 'touch /tmp/x' } })
    await execute(agent, 'call-1', { command: 'touch /tmp/x' }, 'Bash')
    expect(routed).toHaveLength(1)
    agent.destroy()
  })

  // Turn scoping (#121 follow-up): a decision that lands after the turn ended must not survive it.
  describe('approvals are scoped to the turn', () => {
    // Holds the PreToolUse automation event open so the check is still awaiting when the turn ends.
    const gateAutomation = (agent: PiAgent) => {
      let release!: () => void
      const gate = new Promise<void>((resolve) => { release = resolve })
      ;(agent as any).emitAutomationEvent = async () => { await gate }
      return release
    }

    it('an approval that resolves after an abort is discarded and a later request with the same id is refused', async () => {
      initializeModeState(SESSION, 'allow-all')
      const { agent, routed, log } = createAgent()
      const release = gateAutomation(agent)
      const pending = preToolUse(agent, 'call_0', { prompt: 'hi' })
      await agent.abort()
      release()
      await pending
      expect(responses(log, 'pre_tool_use_response').at(-1)).toMatchObject({ action: 'block' })
      // The next turn's provider reuses the id.
      ;(agent as any).turnAbort = new AbortController()
      await execute(agent, 'call_0', { prompt: 'hi' })
      expect(routed).toHaveLength(0)
      expect((responses(log, 'tool_execute_response').at(-1) as any).result.isError).toBe(true)
      agent.destroy()
    })

    it('an approval that resolves after a new turn started is discarded (no abort needed)', async () => {
      initializeModeState(SESSION, 'allow-all')
      const { agent, routed, log } = createAgent()
      const release = gateAutomation(agent)
      const pending = preToolUse(agent, 'call_0', { prompt: 'hi' })
      ;(agent as any).turnAbort = new AbortController()
      release()
      await pending
      expect(responses(log, 'pre_tool_use_response').at(-1)).toMatchObject({ action: 'block' })
      await execute(agent, 'call_0', { prompt: 'hi' })
      expect(routed).toHaveLength(0)
      agent.destroy()
    })

    it('an approval recorded in one turn does not carry over into the next turn', async () => {
      initializeModeState(SESSION, 'allow-all')
      const { agent, routed } = createAgent()
      await preToolUse(agent, 'call_0', { prompt: 'hi' })
      // Start a new turn; the subprocess is unavailable, so the turn ends in an error after its state reset.
      ;(agent as any).ensureSubprocess = async () => { throw new Error('no subprocess in this test') }
      try {
        for await (const _event of agent.chat('next turn')) { /* drain */ }
      } catch { /* expected */ }
      await execute(agent, 'call_0', { prompt: 'hi' })
      expect(routed).toHaveLength(0)
      agent.destroy()
    })

    it('an approval granted within the live turn still works', async () => {
      initializeModeState(SESSION, 'allow-all')
      const { agent, routed } = createAgent()
      const release = gateAutomation(agent)
      const pending = preToolUse(agent, 'call_0', { prompt: 'hi' })
      release()
      await pending
      await execute(agent, 'call_0', { prompt: 'hi' })
      expect(routed).toHaveLength(1)
      agent.destroy()
    })
  })

  it('has no approval-free proxy tools', () => {
    expect([...APPROVAL_FREE_PROXY_TOOLS]).toEqual([])
  })
})
