import type { TurnEvent } from './api'

export type Activity = {
  id: string
  name?: string
  parentId?: string
  status: 'running' | 'completed' | 'failed'
  result?: unknown
}

export type Transcript = {
  answers: string[]
  partial: string
  activity: Activity[]
}

export const emptyTranscript: Transcript = { answers: [], partial: '', activity: [] }

export function appendEvents(previous: Transcript, events: TurnEvent[]): Transcript {
  const answers = [...previous.answers]
  let partial = previous.partial
  const activity = new Map(previous.activity.map(item => [item.id, item]))

  for (const event of events) {
    if (event.type === 'text_delta') {
      partial += event.text ?? ''
    } else if (event.type === 'text_complete') {
      // The final event supplies the complete item, not another delta.
      const text = event.text ?? partial
      if (text) answers.push(text)
      partial = ''
    } else if (event.toolUseId) {
      const prior = activity.get(event.toolUseId)
      activity.set(event.toolUseId, {
        id: event.toolUseId,
        name: event.displayName ?? prior?.name,
        parentId: event.parentToolUseId ?? prior?.parentId,
        status: event.type === 'tool_result' ? (event.isError ? 'failed' : 'completed') : prior?.status ?? 'running',
        result: event.result ?? prior?.result,
      })
    }
  }
  return { answers, partial, activity: [...activity.values()] }
}
