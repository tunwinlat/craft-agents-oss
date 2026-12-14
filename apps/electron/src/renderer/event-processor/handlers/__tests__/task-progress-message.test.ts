import { describe, expect, it } from 'bun:test'
import { processEvent } from '../../processor'
import type { SessionState, TaskProgressEvent, ToolResultEvent } from '../../types'

const SESSION_ID = 'session-1'

function makeState(messages: any[] = []): SessionState {
  return {
    session: { id: SESSION_ID, messages, lastMessageAt: 1, isProcessing: true } as any,
    streaming: null,
  }
}

function progress(fields: Partial<TaskProgressEvent> = {}): TaskProgressEvent {
  return {
    type: 'task_progress',
    sessionId: SESSION_ID,
    toolUseId: 'tu-video',
    elapsedSeconds: 120,
    message: 'Generating video ~42% (120s)',
    ...fields,
  }
}

function toolResult(fields: Partial<ToolResultEvent> = {}): ToolResultEvent {
  return {
    type: 'tool_result',
    sessionId: SESSION_ID,
    toolUseId: 'tu-video',
    toolName: 'mcp__session__generate_video',
    result: 'Saved video to data/media/clip.mp4',
    ...fields,
  }
}

const runningVideo = {
  id: 'tool-msg',
  role: 'tool',
  content: '',
  timestamp: 1,
  toolUseId: 'tu-video',
  toolName: 'mcp__session__generate_video',
  toolInput: { prompt: 'a cat' },
  toolStatus: 'executing',
}

describe('task_progress status text (#29)', () => {
  it('stores the progress message and elapsed time on the running tool message', () => {
    const next = processEvent(makeState([runningVideo]), progress()).state

    expect(next.session.messages[0]).toMatchObject({
      elapsedSeconds: 120,
      toolProgressMessage: 'Generating video ~42% (120s)',
      toolStatus: 'executing',
    })
  })

  it('replaces the message with the latest one', () => {
    let state = processEvent(makeState([runningVideo]), progress()).state
    state = processEvent(state, progress({ elapsedSeconds: 125, message: 'Generating video ~47% (125s)' })).state

    expect(state.session.messages[0]!.toolProgressMessage).toBe('Generating video ~47% (125s)')
    expect(state.session.messages[0]!.elapsedSeconds).toBe(125)
  })

  it('keeps the last message when an event carries only elapsed time', () => {
    let state = processEvent(makeState([runningVideo]), progress()).state
    state = processEvent(state, progress({ elapsedSeconds: 130, message: undefined })).state

    expect(state.session.messages[0]!.toolProgressMessage).toBe('Generating video ~42% (120s)')
    expect(state.session.messages[0]!.elapsedSeconds).toBe(130)
  })

  it('clears the message on tool_result', () => {
    let state = processEvent(makeState([runningVideo]), progress()).state
    state = processEvent(state, toolResult()).state

    expect(state.session.messages[0]!.toolStatus).toBe('completed')
    expect(state.session.messages[0]!.toolProgressMessage).toBeUndefined()
  })

  it('clears the message when the tool fails', () => {
    let state = processEvent(makeState([runningVideo]), progress()).state
    state = processEvent(state, toolResult({ result: 'Error: provider rejected the prompt', isError: true })).state

    expect(state.session.messages[0]!.toolStatus).toBe('error')
    expect(state.session.messages[0]!.toolProgressMessage).toBeUndefined()
  })

  it('does not bring the message back for a progress event that arrives after tool_result', () => {
    let state = processEvent(makeState([runningVideo]), toolResult()).state
    state = processEvent(state, progress()).state

    expect(state.session.messages[0]!.toolStatus).toBe('completed')
    expect(state.session.messages[0]!.toolProgressMessage).toBeUndefined()
  })

  it('is a no-op for an unknown toolUseId', () => {
    const state = makeState([runningVideo])
    const next = processEvent(state, progress({ toolUseId: 'tu-unknown' })).state

    expect(next.session).toBe(state.session)
    expect(next.session.messages[0]).not.toHaveProperty('toolProgressMessage')
  })
})
