import { randomUUID } from 'node:crypto'
import type { AgentEvent } from '@craft-agent/core'

export type NativeCodexTurnEvent = Extract<AgentEvent, { type: 'text_delta' | 'text_complete' | 'tool_start' | 'tool_result' }>
export type NativeCodexTurnResult = { status: 'completed' | 'interrupted' | 'failed' }
export interface NativeCodexTurn {
  readonly threadId: string
  run(text: string, append: (event: NativeCodexTurnEvent) => void, signal?: AbortSignal): Promise<NativeCodexTurnResult>
  close(): void
}

type Status = 'running' | NativeCodexTurnResult['status']
type PublicEvent = Extract<NativeCodexTurnEvent, { type: 'text_delta' | 'text_complete' }>
  | Omit<Extract<NativeCodexTurnEvent, { type: 'tool_start' }>, 'input'>
  | Omit<Extract<NativeCodexTurnEvent, { type: 'tool_result' }>, 'input'>
type Json = Record<string, unknown>
interface Session {
  id: string
  nativeThreadId?: string
  latest?: Turn
}
interface Turn {
  id: string
  sessionId: string
  status: Status
  events: PublicEvent[]
  controller: AbortController
  characters: number
}

const MAX_SESSIONS = 12
const MAX_TEXT = 8_000
const MAX_EVENTS = 1_500
const MAX_CAPTURED_CHARACTERS = 512_000

export class NativeCodexPilotError extends Error {
  constructor(message: string, readonly status: number) { super(message) }
}

/** Pilot-only, state isolated to this server instance. One native thread per beta chat. */
export function createNativeCodexChatPilot(open: (resumeThreadId?: string) => Promise<NativeCodexTurn>) {
  const sessions = new Map<string, Session>()
  let active: Turn | undefined
  let activeHandle: NativeCodexTurn | undefined
  let disposed = false

  function append(turn: Turn, event: NativeCodexTurnEvent) {
    if (turn.status !== 'running' || turn.controller.signal.aborted) return
    // Explicit field selection: tool arguments and SDK/credential objects never cross this route.
    let dto: PublicEvent
    if (event.type === 'text_delta' || event.type === 'text_complete') {
      dto = { type: event.type, text: event.text, turnId: turn.id }
      turn.characters += event.text.length
    } else if (event.type === 'tool_start' && event.toolName === 'codex_subagent') {
      dto = { type: event.type, toolName: 'codex_subagent', toolUseId: event.toolUseId,
        parentToolUseId: event.parentToolUseId, displayName: event.displayName, turnId: turn.id }
    } else if (event.type === 'tool_result' && event.toolName === 'codex_subagent') {
      dto = { type: event.type, toolName: 'codex_subagent', toolUseId: event.toolUseId,
        parentToolUseId: event.parentToolUseId, result: event.result, isError: event.isError, turnId: turn.id }
      turn.characters += event.result.length
    } else return
    if (turn.events.length >= MAX_EVENTS || turn.characters > MAX_CAPTURED_CHARACTERS) {
      turn.status = 'failed'
      turn.controller.abort()
      return
    }
    turn.events.push(dto)
  }

  async function execute(owner: Session, turn: Turn, text: string): Promise<void> {
    let handle: NativeCodexTurn | undefined
    try {
      handle = await open(owner.nativeThreadId)
      activeHandle = handle
      if (turn.controller.signal.aborted) { turn.status = 'interrupted'; return }
      // The runtime verifies it resumed this exact thread rather than creating another.
      if (owner.nativeThreadId && owner.nativeThreadId !== handle.threadId) throw new Error('Unexpected native thread')
      owner.nativeThreadId = handle.threadId
      const result = await handle.run(text, event => append(turn, event), turn.controller.signal)
      if (turn.status === 'running') turn.status = result.status
    } catch {
      // Do not surface model service errors, URLs, or profile data in the staging UI.
      if (turn.status === 'running') turn.status = turn.controller.signal.aborted ? 'interrupted' : 'failed'
    } finally {
      handle?.close()
      if (active === turn) { active = undefined; activeHandle = undefined }
    }
  }

  function start(body: Json): Json {
    if (disposed) throw new NativeCodexPilotError('Native Codex beta is unavailable', 503)
    if (active) throw new NativeCodexPilotError('A native Codex test turn is already running.', 409)
    const text = typeof body.text === 'string' ? body.text.trim() : ''
    if (!text || text.length > MAX_TEXT) throw new NativeCodexPilotError(`Enter a prompt up to ${MAX_TEXT} characters.`, 400)
    let owner = typeof body.sessionId === 'string' ? sessions.get(body.sessionId) : undefined
    if (!owner) {
      if (body.sessionId !== undefined) throw new NativeCodexPilotError('This staging session is no longer available. Start a new test chat.', 404)
      if (sessions.size >= MAX_SESSIONS) throw new NativeCodexPilotError('Staging has reached its test chat limit. Ask the operator to restart the beta.', 409)
      owner = { id: randomUUID() }
      sessions.set(owner.id, owner)
    }
    const turn: Turn = { id: randomUUID(), sessionId: owner.id, controller: new AbortController(), events: [], status: 'running', characters: 0 }
    owner.latest = turn
    active = turn
    void execute(owner, turn, text)
    return { sessionId: owner.id, turnId: turn.id }
  }

  function findTurn(body: Json): Turn {
    const owner = typeof body.sessionId === 'string' ? sessions.get(body.sessionId) : undefined
    const turn = owner?.latest
    if (!turn || turn.id !== body.turnId) throw new NativeCodexPilotError('Native Codex turn not found', 404)
    return turn
  }

  return {
    get isRunning() { return Boolean(active) },
    start,
    poll(body: Json): Json {
      const turn = findTurn(body)
      const after = body.after ?? 0
      if (typeof after !== 'number' || !Number.isSafeInteger(after) || after < 0 || after > turn.events.length) {
        throw new NativeCodexPilotError('Invalid event cursor', 400)
      }
      return { events: turn.events.slice(after), next: turn.events.length, status: turn.status }
    },
    stop(body: Json): Json {
      const turn = findTurn(body)
      if (turn !== active || turn.status !== 'running') return { accepted: false }
      turn.controller.abort()
      return { accepted: true }
    },
    reset() {
      if (active) throw new NativeCodexPilotError('Stop the native Codex test turn before disconnecting.', 409)
      sessions.clear()
    },
    dispose() {
      disposed = true
      active?.controller.abort()
      activeHandle?.close()
      sessions.clear()
    },
  }
}
