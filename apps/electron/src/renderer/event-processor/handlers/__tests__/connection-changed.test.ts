import { describe, expect, it } from 'bun:test'
import { handleConnectionChanged } from '../session'
import type { SessionState, LLMConnectionChangedEvent } from '../../types'

const stateOf = (session: Record<string, unknown>) => ({ session, streaming: null }) as unknown as SessionState
const event = (over: Partial<LLMConnectionChangedEvent>): LLMConnectionChangedEvent =>
  ({ type: 'connection_changed', sessionId: 's1', connectionSlug: '', ...over })

describe('handleConnectionChanged', () => {
  it('sets the connection and branching capability from a real slug', () => {
    const { state } = handleConnectionChanged(stateOf({ id: 's1', supportsBranching: true }), event({ connectionSlug: 'anthropic', supportsBranching: false }))
    expect(state.session).toMatchObject({ llmConnection: 'anthropic', supportsBranching: false })
  })

  it('keeps the connection (even an unset one) when only the branching capability is refreshed', () => {
    const onDefault = handleConnectionChanged(stateOf({ id: 's1', supportsBranching: true }), event({ supportsBranching: false })).state.session
    expect(onDefault.supportsBranching).toBe(false)
    expect(onDefault.llmConnection).toBeUndefined()

    const pinned = handleConnectionChanged(stateOf({ id: 's1', llmConnection: 'codex' }), event({ supportsBranching: true })).state.session
    expect(pinned.llmConnection).toBe('codex')
  })
})
