import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import type { AgentTeam } from '@craft-agent/shared/teams/types'
import { acquireTeamsSubscription, teamsSubscriptionCount } from '../teams'

type Listener = (workspaceId: string, teams: AgentTeam[]) => void

describe('teams:changed subscription', () => {
  let listeners: Listener[]
  let unsubscribed: number
  const g = globalThis as unknown as { window?: unknown }
  const original = g.window

  beforeEach(() => {
    listeners = []
    unsubscribed = 0
    g.window = {
      electronAPI: {
        onTeamsChanged: (cb: Listener) => { listeners.push(cb); return () => { unsubscribed++; listeners = listeners.filter(l => l !== cb) } },
      },
    }
  })
  afterEach(() => { g.window = original })

  it('opens one subscription however many readers mount, and closes it with the last one', () => {
    const applied: string[] = []
    const releaseA = acquireTeamsSubscription(id => applied.push(`a:${id}`))
    const releaseB = acquireTeamsSubscription(id => applied.push(`b:${id}`))
    const releaseC = acquireTeamsSubscription(id => applied.push(`c:${id}`))
    expect(listeners).toHaveLength(1)
    expect(teamsSubscriptionCount()).toBe(1)

    // A push reaches the readers' shared atom once (not once per reader)
    listeners[0]!('ws1', [])
    expect(applied).toHaveLength(1)

    releaseA(); releaseB()
    expect(unsubscribed).toBe(0)
    expect(listeners).toHaveLength(1)
    releaseC()
    expect(unsubscribed).toBe(1)
    expect(teamsSubscriptionCount()).toBe(0)
  })

  it('subscribes again after everyone left', () => {
    acquireTeamsSubscription(() => {})()
    const release = acquireTeamsSubscription(() => {})
    expect(listeners).toHaveLength(1)
    release()
    expect(unsubscribed).toBe(2)
  })
})
