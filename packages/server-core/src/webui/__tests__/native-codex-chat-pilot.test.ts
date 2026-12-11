import { expect, test } from 'bun:test'
import { createNativeCodexChatPilot, NativeCodexPilotError } from '../native-codex-chat-pilot'

async function eventually<T>(check: () => T, ready: (value: T) => boolean): Promise<T> {
  for (let retry = 0; retry < 30; retry++) {
    const result = check()
    if (ready(result)) return result
    await Bun.sleep(5)
  }
  throw new Error('Native pilot test did not settle')
}

test('streams two subordinate workers inside one chat and resumes the same Codex root', async () => {
  const resumed: (string | undefined)[] = []
  const chat = createNativeCodexChatPilot(async resume => {
    resumed.push(resume)
    return {
      threadId: 'native-only-root',
      async run(_text, send) {
        for (const toolUseId of ['worker-1', 'worker-2']) {
          send({ type: 'tool_start', toolName: 'codex_subagent', input: { private: 'should not serialize' }, toolUseId, displayName: 'Codex subagent' })
          send({ type: 'tool_result', toolName: 'codex_subagent', toolUseId, result: 'Completed', isError: false })
        }
        send({ type: 'text_complete', text: 'Read both files.' })
        return { status: 'completed' }
      },
      close() {},
    }
  })
  try {
    const first = chat.start({ text: 'Read both synthetic files' })
    const poll = await eventually(() => chat.poll(first), value => value.status !== 'running')
    expect(poll.status).toBe('completed')
    expect(poll.next).toBe(5)
    expect(JSON.stringify(poll)).not.toContain('should not serialize')
    expect(poll.events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'tool_start', toolUseId: 'worker-1', turnId: first.turnId }),
      expect.objectContaining({ type: 'tool_start', toolUseId: 'worker-2', turnId: first.turnId }),
      expect.objectContaining({ type: 'text_complete', text: 'Read both files.' }),
    ]))
    expect(chat.poll({ ...first, after: 5 }).events).toEqual([])
    expect(() => chat.poll({ ...first, sessionId: 'other-tab' })).toThrow(NativeCodexPilotError)
    expect(() => chat.poll({ ...first, after: 6 })).toThrow('Invalid event cursor')
    const second = chat.start({ text: 'Summarize again', sessionId: first.sessionId })
    expect(second.sessionId).toBe(first.sessionId)
    expect(second.turnId).not.toBe(first.turnId)
    await eventually(() => chat.poll(second), value => value.status !== 'running')
    expect(resumed).toEqual([undefined, 'native-only-root'])
  } finally { chat.dispose() }
})

test('rejects a concurrent turn and requests interruption in the running native process', async () => {
  let entered = false
  const chat = createNativeCodexChatPilot(async () => ({
    threadId: 'private-root',
    async run(_text, _send, signal) {
      entered = true
      if (!signal?.aborted) await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }))
      return { status: 'interrupted' }
    },
    close() {},
  }))
  try {
    const turn = chat.start({ text: 'Run a synthetic turn' })
    await eventually(() => entered, Boolean)
    expect(() => chat.start({ text: 'Concurrent' })).toThrow('already running')
    expect(() => chat.reset()).toThrow('Stop the native')
    expect(chat.stop(turn)).toEqual({ accepted: true })
    expect((await eventually(() => chat.poll(turn), output => output.status !== 'running')).status).toBe('interrupted')
    expect(chat.stop(turn)).toEqual({ accepted: false })
    chat.reset()
    expect(() => chat.poll(turn)).toThrow('not found')
  } finally { chat.dispose() }
})

test('never falls back to a new native root or another provider on resume mismatch', async () => {
  let opens = 0
  let runs = 0
  const chat = createNativeCodexChatPilot(async () => ({
    threadId: `root-${++opens}`,
    async run() { runs++; return { status: 'completed' } },
    close() {},
  }))
  try {
    const first = chat.start({ text: 'First' })
    await eventually(() => chat.poll(first), value => value.status !== 'running')
    const second = chat.start({ text: 'Second', sessionId: first.sessionId })
    expect((await eventually(() => chat.poll(second), value => value.status !== 'running')).status).toBe('failed')
    expect(runs).toBe(1)
  } finally { chat.dispose() }
})
