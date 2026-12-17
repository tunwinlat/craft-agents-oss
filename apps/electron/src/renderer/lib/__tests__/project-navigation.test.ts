import { expect, test } from 'bun:test'
import type { SessionMeta } from '@/atoms/sessions'
import type { NavigationState } from '../../../shared/types'
import { projectSpaceAutoSelection, projectSpaceRedirect } from '../project-navigation'

const mk = (id: string, extra: Partial<SessionMeta> = {}): SessionMeta => ({ id, workspaceId: 'w', ...extra })
const metas = (...ms: SessionMeta[]) => new Map(ms.map(m => [m.id, m]))
const open = (filter: NavigationState extends infer N ? (N extends { navigator: 'sessions'; filter: infer F } ? F : never) : never, id: string): NavigationState =>
  ({ navigator: 'sessions', filter, details: { type: 'session', sessionId: id } })

const A = { id: 'pa', slug: 'alpha' }
const B = { id: 'pb', slug: 'beta', mode: 'orchestration' as const, orchestratorSessionId: 'orch' }

test('a project session opened from All Sessions (deep link, notification) selects its project space', () => {
  const next = projectSpaceRedirect(open({ kind: 'allSessions' }, 's1'), metas(mk('s1', { projectId: 'pa' })), [A, B])
  expect(next).toEqual(open({ kind: 'project', projectSlug: 'alpha' }, 's1'))
})

test('any list kind redirects, including statuses and labels, but Private is left alone', () => {
  const m = metas(mk('s1', { projectId: 'pa' }))
  expect(projectSpaceRedirect(open({ kind: 'state', stateId: 'todo' }, 's1'), m, [A])).not.toBeNull()
  expect(projectSpaceRedirect(open({ kind: 'label', labelId: 'x' }, 's1'), m, [A])).not.toBeNull()
  expect(projectSpaceRedirect(open({ kind: 'private' }, 's1'), m, [A])).toBeNull()
})

test('already in the right space: no redirect; another project\'s space: switches', () => {
  const m = metas(mk('s1', { projectId: 'pa' }))
  expect(projectSpaceRedirect(open({ kind: 'project', projectSlug: 'alpha' }, 's1'), m, [A, B])).toBeNull()
  expect(projectSpaceRedirect(open({ kind: 'project', projectSlug: 'beta' }, 's1'), m, [A, B]))
    .toEqual(open({ kind: 'project', projectSlug: 'alpha' }, 's1'))
})

test('a private session with a project stays out of the project space', () => {
  const m = metas(mk('p', { projectId: 'pa', isPrivate: true }))
  expect(projectSpaceRedirect(open({ kind: 'allSessions' }, 'p'), m, [A])).toBeNull()
  expect(projectSpaceRedirect(open({ kind: 'project', projectSlug: 'alpha' }, 'p'), m, [A]))
    .toEqual(open({ kind: 'allSessions' }, 'p'))
})

test('a session moved out of its project leaves the space; a not-yet-loaded project does not bounce it', () => {
  expect(projectSpaceRedirect(open({ kind: 'project', projectSlug: 'alpha' }, 's'), metas(mk('s')), [A]))
    .toEqual(open({ kind: 'allSessions' }, 's'))
  // projects still loading: the session's project is unknown, so nothing is decided
  expect(projectSpaceRedirect(open({ kind: 'allSessions' }, 's1'), metas(mk('s1', { projectId: 'pa' })), [])).toBeNull()
  expect(projectSpaceRedirect(open({ kind: 'project', projectSlug: 'alpha' }, 's1'), metas(mk('s1', { projectId: 'pa' })), [])).toBeNull()
})

test('unknown sessions and states without a session are left alone', () => {
  expect(projectSpaceRedirect(open({ kind: 'allSessions' }, 'nope'), metas(), [A])).toBeNull()
  expect(projectSpaceRedirect({ navigator: 'sessions', filter: { kind: 'allSessions' }, details: null }, metas(), [A])).toBeNull()
  expect(projectSpaceRedirect({ navigator: 'projects', details: null }, metas(), [A])).toBeNull()
})

test('orchestration spaces auto-select the orchestrator; standard spaces use the normal list rules', () => {
  const m = metas(mk('orch', { projectId: 'pb' }))
  expect(projectSpaceAutoSelection('beta', m, [A, B])).toEqual({ kind: 'orchestrator', sessionId: 'orch' })
  expect(projectSpaceAutoSelection('beta', metas(), [A, B])).toEqual({ kind: 'none-yet' })
  expect(projectSpaceAutoSelection('beta', metas(mk('orch', { projectId: 'pb', isArchived: true })), [A, B])).toEqual({ kind: 'none-yet' })
  expect(projectSpaceAutoSelection('alpha', m, [A, B])).toEqual({ kind: 'standard' })
  expect(projectSpaceAutoSelection('gone', m, [A, B])).toEqual({ kind: 'standard' })
})
