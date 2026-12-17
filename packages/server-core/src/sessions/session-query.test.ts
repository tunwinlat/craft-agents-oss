import { describe, expect, it } from 'bun:test'
import {
  listSessionsForCaller,
  resolveProjectArg,
  sessionInfoExtras,
  type QuerySession,
} from './session-query'

const projects = [
  { id: 'proj_atlas', slug: 'atlas' },
  { id: 'proj_docs', slug: 'docs' },
]
const labelId = (entry: string) => entry.split('::')[0]!

function s(id: string, extra: Partial<QuerySession> = {}): QuerySession {
  return { id, name: id, sessionStatus: 'todo', createdAt: Number(id.replace(/\D/g, '')) || 0, ...extra }
}

const fixtures: QuerySession[] = [
  s('plain1'),
  s('plain2', { labels: ['bug', 'priority::3'] }),
  s('atlas1', { projectId: 'proj_atlas' }),
  s('atlas2', { projectId: 'proj_atlas', team: { teamSlug: 'sec', profileId: 'lead' }, delegation: { kind: 'team', status: 'running', updatedAt: 9 }, parentSessionId: 'atlas1' }),
  s('docs1', { projectId: 'proj_docs' }),
  s('secret', { isPrivate: true }),
  s('secretAtlas', { isPrivate: true, projectId: 'proj_atlas' }),
]
const ids = (r: { sessions: { id: string }[] }) => r.sessions.map(x => x.id).sort()

describe('list_sessions project scope', () => {
  it('a caller outside any project sees non-project sessions and the hidden count', () => {
    const r = listSessionsForCaller(fixtures, { id: 'plain1' }, projects, undefined, labelId)
    expect(ids(r)).toEqual(['plain1', 'plain2'])
    expect(r.projectSessionsHidden).toBe(3)
    expect(r.hint).toContain('project: "*"')
    expect(r.total).toBe(2)
  })

  it('reports zero hidden without a hint when nothing is hidden', () => {
    const r = listSessionsForCaller([s('a')], { id: 'a' }, projects, undefined, labelId)
    expect(r.projectSessionsHidden).toBe(0)
    expect(r.hint).toBeUndefined()
  })

  it('the hidden count follows the other filters', () => {
    const r = listSessionsForCaller(fixtures, { id: 'plain1' }, projects, { search: 'atlas' }, labelId)
    expect(ids(r)).toEqual([])
    expect(r.projectSessionsHidden).toBe(2)
  })

  it('a caller inside a project defaults to its own project', () => {
    const r = listSessionsForCaller(fixtures, { id: 'atlas1', projectId: 'proj_atlas' }, projects, undefined, labelId)
    expect(ids(r)).toEqual(['atlas1', 'atlas2'])
    expect(r.projectSessionsHidden).toBeUndefined()
  })

  it('project accepts an id, a slug or "*"', () => {
    const outside = { id: 'plain1' }
    expect(ids(listSessionsForCaller(fixtures, outside, projects, { project: 'docs' }, labelId))).toEqual(['docs1'])
    expect(ids(listSessionsForCaller(fixtures, outside, projects, { project: 'proj_atlas' }, labelId))).toEqual(['atlas1', 'atlas2'])
    const all = listSessionsForCaller(fixtures, outside, projects, { project: '*' }, labelId)
    expect(ids(all)).toEqual(['atlas1', 'atlas2', 'docs1', 'plain1', 'plain2'])
    expect(all.projectSessionsHidden).toBeUndefined()
  })

  it('an inside caller can look outside its project with "*" or another project', () => {
    const inside = { id: 'atlas1', projectId: 'proj_atlas' }
    expect(ids(listSessionsForCaller(fixtures, inside, projects, { project: 'docs' }, labelId))).toEqual(['docs1'])
    expect(ids(listSessionsForCaller(fixtures, inside, projects, { project: '*' }, labelId))).toContain('plain1')
  })

  it('project is matched exactly against loaded projects, never used as a path (S10)', () => {
    for (const evil of ['../../wsB/projects/secret', '../atlas', 'ATLAS', ' atlas/ ', 'atlas\0', 'proj_atlas/..']) {
      expect(() => listSessionsForCaller(fixtures, { id: 'x' }, projects, { project: evil }, labelId)).toThrow(/Project not found/)
    }
    // Whitespace around an exact value is tolerated, nothing else is
    expect(ids(listSessionsForCaller(fixtures, { id: 'x' }, projects, { project: ' atlas ' }, labelId))).toEqual(['atlas1', 'atlas2'])
  })

  it('an unknown project is an error that names the known slugs', () => {
    expect(() => listSessionsForCaller(fixtures, { id: 'x' }, projects, { project: 'nope' }, labelId)).toThrow(/Project not found.*atlas, docs/)
    expect(() => resolveProjectArg('nope', [])).toThrow(/no projects/)
  })

  it('parentSessionId lists the direct children, wherever they live', () => {
    const r = listSessionsForCaller(fixtures, { id: 'plain1' }, projects, { parentSessionId: 'atlas1' }, labelId)
    expect(ids(r)).toEqual(['atlas2'])
    expect(r.projectSessionsHidden).toBeUndefined()
  })

  it('items carry projectSlug, team and delegation', () => {
    const r = listSessionsForCaller(fixtures, { id: 'x' }, projects, { project: 'atlas' }, labelId)
    const child = r.sessions.find(x => x.id === 'atlas2')!
    expect(child).toMatchObject({
      projectId: 'proj_atlas', projectSlug: 'atlas', parentSessionId: 'atlas1',
      team: { teamSlug: 'sec', profileId: 'lead' },
      delegation: { kind: 'team', status: 'running', updatedAt: 9 },
    })
    expect(r.sessions.find(x => x.id === 'atlas1')).not.toHaveProperty('delegation')
  })

  it('a deleted project leaves projectId without a slug', () => {
    const r = listSessionsForCaller([s('orphan', { projectId: 'proj_gone' })], { id: 'x' }, projects, { project: '*' }, labelId)
    expect(r.sessions[0]).toMatchObject({ projectId: 'proj_gone' })
    expect(r.sessions[0]).not.toHaveProperty('projectSlug')
  })
})

describe('list_sessions private filtering and paging (unchanged)', () => {
  it('never lists another private session, in or out of a project', () => {
    for (const project of [undefined, '*', 'atlas']) {
      const r = listSessionsForCaller(fixtures, { id: 'plain1' }, projects, { project }, labelId)
      expect(ids(r)).not.toContain('secret')
      expect(ids(r)).not.toContain('secretAtlas')
    }
  })

  it('a private caller sees itself', () => {
    const r = listSessionsForCaller(fixtures, { id: 'secret', isPrivate: true }, projects, undefined, labelId)
    expect(ids(r)).toEqual(['plain1', 'plain2', 'secret'])
  })

  it('does not count private project sessions as hidden project sessions', () => {
    const r = listSessionsForCaller(fixtures, { id: 'plain1' }, projects, undefined, labelId)
    expect(r.projectSessionsHidden).toBe(3) // atlas1, atlas2, docs1; not secretAtlas
  })

  it('filters by status, label id and search, sorts and pages', () => {
    const data = [s('a1', { sessionStatus: 'done' }), s('a2', { labels: ['priority::3'] }), s('a3'), s('b4')]
    expect(ids(listSessionsForCaller(data, { id: 'a1' }, projects, { status: 'done' }, labelId))).toEqual(['a1'])
    expect(ids(listSessionsForCaller(data, { id: 'a1' }, projects, { label: 'priority' }, labelId))).toEqual(['a2'])
    expect(ids(listSessionsForCaller(data, { id: 'a1' }, projects, { search: 'B' }, labelId))).toEqual(['b4'])
    const page = listSessionsForCaller(data, { id: 'a1' }, projects, { limit: 2, offset: 1 }, labelId)
    expect(page.sessions.map(x => x.id)).toEqual(['a3', 'a2'])
    expect(page.total).toBe(4)
    expect(listSessionsForCaller(data, { id: 'a1' }, projects, { limit: 5000 }, labelId).returned).toBe(4)
  })
})

describe('get_session_info extras', () => {
  it('adds slug, team and delegation', () => {
    expect(sessionInfoExtras({ projectId: 'proj_atlas', team: { teamSlug: 't', profileId: 'p' }, delegation: { kind: 'member', status: 'failed', updatedAt: 5 } }, projects))
      .toEqual({ projectSlug: 'atlas', team: { teamSlug: 't', profileId: 'p' }, delegation: { kind: 'member', status: 'failed', updatedAt: 5 } })
    expect(sessionInfoExtras({}, projects)).toEqual({})
  })
})
