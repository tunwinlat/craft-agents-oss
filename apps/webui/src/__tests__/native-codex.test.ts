import { describe, expect, test } from 'bun:test'
import { openAiVerificationUrl, PilotError, poll } from '../native-codex/api'
import { appendEvents, emptyTranscript } from '../native-codex/transcript'

describe('Native Codex frontend', () => {
  test('only opens the HTTPS OpenAI authentication origin', () => {
    const allowed = 'https://auth.openai.com/codex/device'
    expect(openAiVerificationUrl(allowed)).toBe(allowed)
    for (const url of [
      '//auth.openai.com/codex/device',
      'http://auth.openai.com/codex/device',
      'https://auth.openai.com.evil.example/codex/device',
      'https://user:fake@auth.openai.com/codex/device',
      'https://auth.openai.com:8443/codex/device',
      'javascript:void(0)',
    ]) expect(openAiVerificationUrl(url)).toBeNull()
  })

  test('replaces a streamed item with its completed text without appending it twice', () => {
    const partial = appendEvents(emptyTranscript, [
      { type: 'text_delta', text: 'Par' },
      { type: 'text_delta', text: 'tial' },
    ])
    expect(partial.partial).toBe('Partial')
    const final = appendEvents(partial, [
      { type: 'text_complete', text: 'Actual answer' },
      { type: 'text_delta', text: 'Second item' },
      { type: 'text_complete' },
    ])
    expect(final).toEqual({ answers: ['Actual answer', 'Second item'], partial: '', activity: [] })
    expect(partial.partial).toBe('Partial')
  })

  test('merges nested activity across polls, including results with no start', () => {
    const started = appendEvents(emptyTranscript, [
      { type: 'tool_start', toolUseId: 'p', displayName: 'Release reader' },
      { type: 'tool_start', toolUseId: 'c', displayName: 'Support reader', parentToolUseId: 'p' },
    ])
    const finished = appendEvents(started, [
      { type: 'tool_result', toolUseId: 'c', result: '<b>Raw text</b>' },
      { type: 'tool_result', toolUseId: 'p', isError: true },
      { type: 'tool_result', toolUseId: 'late', result: 'Done' },
    ])
    expect(finished.activity).toMatchObject([
      { id: 'p', name: 'Release reader', status: 'failed' },
      { id: 'c', name: 'Support reader', parentId: 'p', status: 'completed', result: '<b>Raw text</b>' },
      { id: 'late', status: 'completed' },
    ])
  })

  test('polling never overlaps a read and aborts in-flight work on cleanup', async () => {
    let reads = 0
    let signal: AbortSignal | undefined
    let finish!: (value: boolean) => void
    const errors: string[] = []
    const cleanup = poll(1, arg => {
      reads++
      signal = arg
      return new Promise(resolve => { finish = resolve })
    }, message => errors.push(message))
    await Bun.sleep(8)
    expect(reads).toBe(1)
    cleanup()
    expect(signal?.aborted).toBe(true)
    finish(false)
    await Bun.sleep(8)
    expect(reads).toBe(1)
    expect(errors).toEqual([])
  })

  test('reports fatal polling errors without continuing', async () => {
    let reads = 0
    const error = new PilotError('Turn not found', 404)
    const seen: unknown[] = []
    const cleanup = poll(1, async () => { reads++; throw error }, (...args) => seen.push(args))
    await Bun.sleep(8)
    cleanup()
    expect(reads).toBe(1)
    expect(seen).toEqual([['Turn not found', false, error]])
  })
})
