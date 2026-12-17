import { describe, it, expect } from 'bun:test'
import { parseCompoundRoute, parseRouteToNavigationState, buildRouteFromNavigationState, parseRoute } from '../route-parser'
import { routes } from '../routes'
import { getNavigationStateKey, isSessionsNavigation, parseNavigationStateKey } from '../types'

describe('route-parser: project space routes', () => {
  it('parses project/<slug> and project/<slug>/session/<id>', () => {
    expect(parseCompoundRoute('project/atlas')!.sessionFilter).toEqual({ kind: 'project', projectSlug: 'atlas' })
    const withSession = parseCompoundRoute('project/atlas/session/s1')!
    expect(withSession.sessionFilter).toEqual({ kind: 'project', projectSlug: 'atlas' })
    expect(withSession.details).toEqual({ type: 'session', id: 's1' })
    expect(parseCompoundRoute('project')).toBeNull()
  })

  it('does not collide with the projects settings route', () => {
    const state = parseRouteToNavigationState('projects/project/atlas')
    expect(state).toEqual({ navigator: 'projects', details: { type: 'project', projectSlug: 'atlas' } })
  })

  it('round-trips through navigation state', () => {
    for (const route of [routes.view.projectSpace('atlas'), routes.view.projectSpace('atlas', 's1'), routes.view.projectSpace('a b', 's1')]) {
      const state = parseRouteToNavigationState(route)
      if (!state || !isSessionsNavigation(state)) throw new Error('expected sessions navigation')
      expect(state.filter.kind).toBe('project')
      expect(buildRouteFromNavigationState(state)).toBe(route)
    }
    expect(routes.view.projectSpace('a b', 's1')).toBe('project/a%20b/session/s1')
  })

  it('survives the view-route layer (parseRoute) for list and session routes', () => {
    expect(parseRoute('project/atlas')).toMatchObject({ type: 'view', name: 'project', id: 'atlas' })
    expect(parseRoute('project/atlas/session/s1')).toMatchObject({ type: 'view', name: 'session', id: 's1', params: { filter: 'project', projectSlug: 'atlas' } })
  })

  it('has a stable navigation-state key', () => {
    const state = parseRouteToNavigationState('project/atlas')!
    const key = getNavigationStateKey(state)
    expect(key).toBe('project:atlas')
    expect(parseNavigationStateKey(key)).toEqual({ navigator: 'sessions', filter: { kind: 'project', projectSlug: 'atlas' }, details: null })
  })
})
