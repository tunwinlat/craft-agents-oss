import { expect, test } from 'bun:test'
import type { SessionMeta } from '@/atoms/sessions'
import {
  buildSessionDrawer, countsAsProjectUnread, findOrchestrator, projectNeedsInputMap, projectOfSession, projectUnreadMap,
  selectProjectSessions, sessionsNeedingInput,
} from '../project-space'

const mk = (id: string, extra: Partial<SessionMeta> = {}): SessionMeta => ({ id, workspaceId: 'w', ...extra })
const metaMap = (...ms: SessionMeta[]) => new Map(ms.map(m => [m.id, m]))
const del = (status: 'running' | 'delivered' = 'delivered', updatedAt = 0) =>
  ({ kind: 'team', title: 't', task: 't', status, startedAt: 0, updatedAt }) as SessionMeta['delegation']

const P1 = { id: 'p1', slug: 'alpha' }
const P2 = { id: 'p2', slug: 'beta', mode: 'orchestration' as const, orchestratorSessionId: 'orch' }

test('projectOfSession resolves a project-scoped session to its project; private and unknown do not', () => {
  expect(projectOfSession(mk('a', { projectId: 'p1' }), [P1, P2])).toBe(P1)
  expect(projectOfSession(mk('a', { projectId: 'p1', isPrivate: true }), [P1])).toBeUndefined()
  expect(projectOfSession(mk('a', { projectId: 'gone' }), [P1])).toBeUndefined()
  expect(projectOfSession(mk('a'), [P1])).toBeUndefined()
  expect(projectOfSession(undefined, [P1])).toBeUndefined()
})

test('selectProjectSessions: this project only, no private/hidden/archived, newest first', () => {
  const metas = [
    mk('old', { projectId: 'p1', lastMessageAt: 10 }),
    mk('new', { projectId: 'p1', lastMessageAt: 50 }),
    mk('other', { projectId: 'p2', lastMessageAt: 99 }),
    mk('main', { lastMessageAt: 99 }),
    mk('priv', { projectId: 'p1', isPrivate: true, lastMessageAt: 99 }),
    mk('hid', { projectId: 'p1', hidden: true, lastMessageAt: 99 }),
    mk('arch', { projectId: 'p1', isArchived: true, lastMessageAt: 99 }),
    mk('run', { projectId: 'p1', triggeredBy: { automationName: 'x' }, lastMessageAt: 5 }),
  ]
  expect(selectProjectSessions(metas, 'p1').map(s => s.id)).toEqual(['new', 'old', 'run'])
  expect(selectProjectSessions(metas, 'p1', { includeArchived: true }).map(s => s.id)).toEqual(['arch', 'new', 'old', 'run'])
})

test('findOrchestrator: missing, archived and foreign sessions are treated as absent', () => {
  expect(findOrchestrator(P2, metaMap(mk('orch', { projectId: 'p2' })))?.id).toBe('orch')
  expect(findOrchestrator(P2, metaMap())).toBeUndefined()
  expect(findOrchestrator(P2, metaMap(mk('orch', { projectId: 'p2', isArchived: true })))).toBeUndefined()
  expect(findOrchestrator(P2, metaMap(mk('orch', { projectId: 'p1' })))).toBeUndefined()
  expect(findOrchestrator(P1, metaMap(mk('orch', { projectId: 'p1' })))).toBeUndefined()
})

test('buildSessionDrawer groups team sessions by team and puts the rest under earlier', () => {
  const sessions = [
    mk('orch', { projectId: 'p2', lastMessageAt: 100 }),
    mk('a1', { projectId: 'p2', team: { teamSlug: 'backend', profileId: 'lead' }, lastMessageAt: 20 }),
    mk('a2', { projectId: 'p2', team: { teamSlug: 'backend', profileId: 'dev' }, lastMessageAt: 40 }),
    mk('b1', { projectId: 'p2', team: { teamSlug: 'design', profileId: 'lead' }, lastMessageAt: 90 }),
    mk('e1', { projectId: 'p2', lastMessageAt: 1 }),
    mk('e2', { projectId: 'p2', lastMessageAt: 2 }),
  ]
  const d = buildSessionDrawer(sessions, 'orch')
  expect(d.teams.map(t => [t.teamSlug, t.sessions.map(s => s.id)])).toEqual([['design', ['b1']], ['backend', ['a2', 'a1']]])
  expect(d.earlier.map(s => s.id)).toEqual(['e2', 'e1'])
})

test('unread: standard projects count everything; orchestration projects skip delegations under a parent in the project', () => {
  const orch = mk('orch', { projectId: 'p2' })
  const child = mk('c', { projectId: 'p2', parentSessionId: 'orch', delegation: del(), hasUnread: true })
  const orphanDelegation = mk('d', { projectId: 'p2', parentSessionId: 'elsewhere', delegation: del(), hasUnread: true })
  const map = metaMap(orch, child, orphanDelegation)
  expect(countsAsProjectUnread(child, P2, map)).toBe(false)
  expect(countsAsProjectUnread(orphanDelegation, P2, map)).toBe(true)
  expect(countsAsProjectUnread(child, P1, map)).toBe(true)
  expect(countsAsProjectUnread({ ...child, isArchived: true }, P1, map)).toBe(false)

  const std = mk('s', { projectId: 'p1', hasUnread: true })
  const meta2 = metaMap(orch, child, std)
  const u = projectUnreadMap([orch, child, std], [P1, P2], meta2)
  expect(u.get('p1')).toBe(true)
  expect(u.get('p2')).toBeUndefined()
  // an unread orchestrator does count
  expect(projectUnreadMap([{ ...orch, hasUnread: true }], [P2], meta2).get('p2')).toBe(true)
})

test('private sessions never reach the drawer, the unread dot or the needs-input surfaces, even with Private unlocked', () => {
  const priv = mk('priv', {
    projectId: 'p2', isPrivate: true, hasUnread: true, parentSessionId: 'orch', team: { teamSlug: 'backend', profileId: 'dev' },
    delegation: del('running', 5), lastMessageAt: 99,
  })
  const orch = mk('orch', { projectId: 'p2' })
  const map = metaMap(orch, priv)
  const d = buildSessionDrawer([orch, priv], 'orch')
  expect(d.teams).toEqual([])
  expect(d.earlier).toEqual([])
  expect(d.archived).toEqual([])
  expect(projectUnreadMap([orch, priv], [P2], map).get('p2')).toBeUndefined()
  expect(sessionsNeedingInput([orch, priv], 'p2', () => true).map(s => s.id)).toEqual(['orch'])
  expect(projectNeedsInputMap([priv], [P2], () => true).get('p2')).toBeUndefined()
})

test('drawer: archived sessions get their own group', () => {
  const d = buildSessionDrawer([mk('a', { projectId: 'p1', isArchived: true, lastMessageAt: 3 }), mk('b', { projectId: 'p1', lastMessageAt: 1 })], undefined)
  expect(d.archived.map(s => s.id)).toEqual(['a'])
  expect(d.earlier.map(s => s.id)).toEqual(['b'])
})

test('needs-input: a hidden-from-lists team session waiting on a prompt is surfaced; archived and other projects are not', () => {
  const wait = mk('w', { projectId: 'p2', parentSessionId: 'orch', delegation: del('running'), team: { teamSlug: 'backend', profileId: 'dev' }, lastMessageAt: 9 })
  const other = mk('o', { projectId: 'p1' })
  const old = mk('old', { projectId: 'p2', isArchived: true })
  const pending = (id: string) => id === 'w' || id === 'o' || id === 'old'
  expect(sessionsNeedingInput([wait, other, old], 'p2', pending).map(s => s.id)).toEqual(['w'])
  const m = projectNeedsInputMap([wait, other, old], [P1, P2], pending)
  expect(m.get('p2')).toBe(true)
  expect(m.get('p1')).toBe(true)
  expect(projectNeedsInputMap([old], [P2], pending).get('p2')).toBeUndefined()
})
