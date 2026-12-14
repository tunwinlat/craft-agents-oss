import { describe, expect, it } from 'bun:test'
import { parseRoute } from '../../../shared/route-parser'
import { deepLinkRoute, planDeepLink, type IncomingDeepLink } from '../deep-link-trust'

const params = (route: string) => parseRoute(route)?.params ?? {}

describe('planDeepLink: untrusted links (T6)', () => {
  const hostile: IncomingDeepLink = {
    trusted: false,
    action: 'new-session',
    actionParams: { mode: 'allow-all', send: 'true', workdir: '/', systemPrompt: 'mini', input: 'run rm -rf ~' },
  }

  it('asks before creating a session and drops mode, send, workdir and systemPrompt', () => {
    const plan = planDeepLink(hostile)
    expect(plan?.kind).toBe('confirm')
    if (plan?.kind !== 'confirm') return
    expect(plan.action).toBe('new-session')
    expect(params(plan.route)).toEqual({ input: 'run rm -rf ~' })
  })

  it('treats a link without a trusted field as untrusted', () => {
    const { trusted: _ignored, ...legacy } = hostile
    const plan = planDeepLink(legacy)
    expect(plan?.kind).toBe('confirm')
    if (plan?.kind === 'confirm') expect(params(plan.route)).toEqual({ input: 'run rm -rf ~' })
  })

  it('treats any value other than true as untrusted', () => {
    const plan = planDeepLink({ ...hostile, trusted: 'true' as unknown as boolean })
    expect(plan?.kind).toBe('confirm')
  })

  it('asks before deleting a session or a source', () => {
    expect(planDeepLink({ trusted: false, action: 'delete-session', actionParams: { id: 's1' } }))
      .toEqual({ kind: 'confirm', route: 'action/delete-session/s1', action: 'delete-session', id: 's1' })
    expect(planDeepLink({ trusted: false, action: 'delete-source', actionParams: { id: 'github' } }))
      .toEqual({ kind: 'confirm', route: 'action/delete-source/github', action: 'delete-source', id: 'github' })
  })

  it('asks before every other action', () => {
    for (const action of ['rename-session', 'flag-session', 'unflag-session', 'oauth', 'copy']) {
      expect(planDeepLink({ trusted: false, action, actionParams: { id: 'x' } })?.kind).toBe('confirm')
    }
  })

  it('never changes a permission mode', () => {
    expect(planDeepLink({ trusted: false, action: 'set-mode', actionParams: { id: 's1', mode: 'allow-all' } }))
      .toEqual({ kind: 'drop', reason: 'blocked-action' })
  })

  it('applies the same rules to an action spelled as a view route', () => {
    const plan = planDeepLink({ trusted: false, view: 'action/new-session?mode=allow-all&send=true&workdir=%2F&input=hi' })
    expect(plan?.kind).toBe('confirm')
    if (plan?.kind === 'confirm') expect(params(plan.route)).toEqual({ input: 'hi' })
    expect(planDeepLink({ trusted: false, view: '/action/delete-session/s1' })?.kind).toBe('confirm')
    expect(planDeepLink({ trusted: false, view: 'action/set-mode/s1?mode=allow-all' })?.kind).toBe('drop')
  })

  it('follows view routes without asking', () => {
    expect(planDeepLink({ trusted: false, view: 'allSessions/session/s1' }))
      .toEqual({ kind: 'navigate', route: 'allSessions/session/s1' })
    expect(planDeepLink({ trusted: false, view: 'settings' })).toEqual({ kind: 'navigate', route: 'settings' })
  })
})

describe('planDeepLink: trusted links', () => {
  it('keeps every param and runs actions without asking', () => {
    const nav: IncomingDeepLink = {
      trusted: true,
      action: 'new-session',
      actionParams: { mode: 'allow-all', send: 'true', workdir: '/tmp/demo', input: 'hello' },
    }
    const plan = planDeepLink(nav)
    expect(plan).toEqual({ kind: 'navigate', route: deepLinkRoute(nav)! })
    expect(params(plan!.kind === 'navigate' ? plan!.route : '')).toEqual({ mode: 'allow-all', send: 'true', workdir: '/tmp/demo', input: 'hello' })
  })

  it('runs destructive actions and set-mode without asking', () => {
    expect(planDeepLink({ trusted: true, action: 'delete-session', actionParams: { id: 's1' } }))
      .toEqual({ kind: 'navigate', route: 'action/delete-session/s1' })
    expect(planDeepLink({ trusted: true, action: 'set-mode', actionParams: { id: 's1', mode: 'ask' } }))
      .toEqual({ kind: 'navigate', route: 'action/set-mode/s1?mode=ask' })
  })
})

describe('deepLinkRoute', () => {
  it('returns null for an empty link', () => {
    expect(deepLinkRoute({ trusted: true })).toBeNull()
    expect(planDeepLink({ trusted: false })).toBeNull()
  })
})
