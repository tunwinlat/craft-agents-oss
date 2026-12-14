import { describe, expect, it } from 'bun:test'
import { SessionManager, createManagedSession } from './SessionManager.ts'

// #20: a ChatGPT sign-out or sign-in reaches every live Native Codex agent (whatever connection
// the session is on now), so none keeps running on the old tokens.
describe('SessionManager.releaseNativeCodexClients', () => {
  const workspace = { id: 'ws-test', name: 'Test', rootPath: '/tmp/never-written', createdAt: 1 }

  it('releases every agent that can hold Codex credentials, waits for them, and survives failures', async () => {
    const sm = new SessionManager()
    const sessions = (sm as unknown as { sessions: Map<string, ReturnType<typeof createManagedSession>> }).sessions
    const released: string[] = []
    let finished = false
    const codexAgent = (id: string, fail = false) => ({
      releaseClientForAuthChange: async () => {
        await new Promise(resolve => setTimeout(resolve, 10))
        if (fail) throw new Error('boom')
        released.push(id)
      },
    })
    const add = (id: string, agent: unknown) => {
      const managed = createManagedSession({ id, name: id }, workspace as never, { messagesLoaded: true })
      managed.agent = agent as never
      sessions.set(id, managed)
    }
    add('codex-a', codexAgent('codex-a'))
    add('codex-b', codexAgent('codex-b'))
    add('codex-failing', codexAgent('codex-failing', true))
    add('claude', { postInit: async () => {} }) // no Codex runtime: untouched
    add('not-started', null)

    await sm.releaseNativeCodexClients().then(() => { finished = true })
    expect(finished).toBe(true)
    expect(released.sort()).toEqual(['codex-a', 'codex-b'])
  })
})
