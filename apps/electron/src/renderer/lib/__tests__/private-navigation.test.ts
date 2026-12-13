import { describe, expect, it } from 'bun:test'
import { routes } from '../../../shared/routes'
import { parseRouteToNavigationState } from '../../../shared/route-parser'
import {
  privateArrivalAction,
  privateEnabledFor,
  sessionRouteForFilter,
  shouldRelockPrivate,
  type PrivateArrivalState,
} from '../private-navigation'

describe('sessionRouteForFilter (open in new panel, #28)', () => {
  it('keeps a session opened from the Private list in a Private route', () => {
    expect(sessionRouteForFilter({ kind: 'private' }, 'abc')).toBe(routes.view.private('abc'))
  })

  it('falls back to All Sessions without a filter', () => {
    expect(sessionRouteForFilter(undefined, 'abc')).toBe(routes.view.allSessions('abc'))
    expect(sessionRouteForFilter(null, 'abc')).toBe(routes.view.allSessions('abc'))
  })

  it('keeps the other lists the session was opened from', () => {
    expect(sessionRouteForFilter({ kind: 'allSessions' }, 'abc')).toBe(routes.view.allSessions('abc'))
    expect(sessionRouteForFilter({ kind: 'flagged' }, 'abc')).toBe(routes.view.flagged('abc'))
    expect(sessionRouteForFilter({ kind: 'automationRuns' }, 'abc')).toBe(routes.view.automationRuns('abc'))
    expect(sessionRouteForFilter({ kind: 'state', stateId: 'todo' }, 'abc')).toBe(routes.view.state('todo', 'abc'))
    expect(sessionRouteForFilter({ kind: 'label', labelId: 'bug' }, 'abc')).toBe(routes.view.label('bug', 'abc'))
  })

  it('builds a route that parses back to the same list and session', () => {
    const state = parseRouteToNavigationState(sessionRouteForFilter({ kind: 'private' }, 'abc'))
    expect(state).toMatchObject({ navigator: 'sessions', filter: { kind: 'private' }, details: { type: 'session', sessionId: 'abc' } })
  })
})

describe('privateEnabledFor (three-state, #28)', () => {
  it('is undefined until the settings load', () => {
    expect(privateEnabledFor(null, 'ws-1')).toBeUndefined()
  })

  it('is undefined while a newly selected workspace loads (no carry-over from the previous one)', () => {
    expect(privateEnabledFor({ workspaceId: 'ws-1', enabled: true }, 'ws-2')).toBeUndefined()
  })

  it('is the loaded value for the active workspace', () => {
    expect(privateEnabledFor({ workspaceId: 'ws-1', enabled: true }, 'ws-1')).toBe(true)
    expect(privateEnabledFor({ workspaceId: 'ws-1', enabled: false }, 'ws-1')).toBe(false)
  })

  it('is undefined without an active workspace', () => {
    expect(privateEnabledFor({ workspaceId: 'ws-1', enabled: true }, null)).toBeUndefined()
  })
})

describe('privateArrivalAction (reload / deep link to Private, #28)', () => {
  const locked: PrivateArrivalState = {
    filterKind: 'private',
    workspaceId: 'ws-1',
    unlocked: false,
    privateEnabled: true,
    promptOpen: false,
    promptDismissed: false,
  }

  it('waits while the workspace settings are loading instead of redirecting', () => {
    expect(privateArrivalAction({ ...locked, privateEnabled: undefined })).toBe('none')
  })

  it('asks for the PIN once Private is known to be on', () => {
    expect(privateArrivalAction(locked)).toBe('prompt')
  })

  it('leaves for All Sessions once Private is known to be off', () => {
    expect(privateArrivalAction({ ...locked, privateEnabled: false })).toBe('redirect')
  })

  it('does nothing outside the Private list, when unlocked, or while the prompt is open or was cancelled', () => {
    expect(privateArrivalAction({ ...locked, filterKind: 'allSessions' })).toBe('none')
    expect(privateArrivalAction({ ...locked, filterKind: undefined })).toBe('none')
    expect(privateArrivalAction({ ...locked, workspaceId: null })).toBe('none')
    expect(privateArrivalAction({ ...locked, unlocked: true })).toBe('none')
    expect(privateArrivalAction({ ...locked, promptOpen: true })).toBe('none')
    expect(privateArrivalAction({ ...locked, promptDismissed: true })).toBe('none')
  })
})

describe('shouldRelockPrivate (#28)', () => {
  it('relocks only when the last panel showing Private stops showing it', () => {
    expect(shouldRelockPrivate(true, false)).toBe(true)
    expect(shouldRelockPrivate(true, true)).toBe(false)
    expect(shouldRelockPrivate(false, true)).toBe(false)
    expect(shouldRelockPrivate(false, false)).toBe(false)
  })
})
