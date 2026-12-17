import { describe, expect, it } from 'bun:test'
import type { SessionMeta } from '@/atoms/sessions'
import { projectMoveLock, selectableProjects, selectionMoveLock } from '../project-move-lock'

const mk = (id: string, extra: Partial<SessionMeta> = {}): SessionMeta => ({ id, workspaceId: 'w', ...extra })
const del = { kind: 'team', status: 'delivered', title: 't', task: 't', startedAt: 1, updatedAt: 1 } as SessionMeta['delegation']
const orch = mk('orch', { projectId: 'p' })
const child = mk('child', { projectId: 'p', parentSessionId: 'orch', delegation: del })
const plain = mk('plain', { projectId: 'p' })
const loose = mk('loose')
const map = new Map([orch, child, plain, loose].map(s => [s.id, s]))
const ORCH_PROJECT = { id: 'p', mode: 'orchestration' as const, orchestratorSessionId: 'orch' }

describe('projectMoveLock (P6)', () => {
  it('locks the orchestrator of an orchestration project', () => {
    expect(projectMoveLock(orch, [ORCH_PROJECT], map)).toBe('orchestrator')
  })

  it('locks delegated team/member sessions whose parent is in the same project', () => {
    expect(projectMoveLock(child, [ORCH_PROJECT], map)).toBe('delegated')
    // also in a standard project: the delegation is still part of its parent's work
    expect(projectMoveLock(child, [{ id: 'p', mode: 'standard' }], map)).toBe('delegated')
  })

  it('leaves plain project sessions, unbound sessions and unknown ids movable', () => {
    expect(projectMoveLock(plain, [ORCH_PROJECT], map)).toBeNull()
    expect(projectMoveLock(loose, [ORCH_PROJECT], map)).toBeNull()
    expect(projectMoveLock(undefined, [ORCH_PROJECT], map)).toBeNull()
  })

  it('a former orchestrator in a project back in standard mode is a plain session; a delegation whose parent left the project is movable', () => {
    expect(projectMoveLock(orch, [{ id: 'p', mode: 'standard', orchestratorSessionId: 'orch' }], map)).toBeNull()
    const moved = new Map(map).set('orch', mk('orch', { projectId: 'other' }))
    expect(projectMoveLock(child, [ORCH_PROJECT], moved)).toBeNull()
    expect(projectMoveLock(child, [ORCH_PROJECT], new Map())).toBeNull()
  })

  it('a delegated session of a different project than its parent is not locked', () => {
    expect(projectMoveLock(mk('x', { projectId: 'q', parentSessionId: 'orch', delegation: del }), [ORCH_PROJECT], map)).toBeNull()
  })
})

describe('selectionMoveLock', () => {
  it('any locked session blocks the batch', () => {
    expect(selectionMoveLock([plain, child], [ORCH_PROJECT], map)).toBe('delegated')
    expect(selectionMoveLock([plain, orch], [ORCH_PROJECT], map)).toBe('orchestrator')
    expect(selectionMoveLock([plain, loose], [ORCH_PROJECT], map)).toBeNull()
    expect(selectionMoveLock([], [ORCH_PROJECT], map)).toBeNull()
  })
})

describe('selectableProjects (P8)', () => {
  const projects = [{ id: 'a' }, { id: 'b', archived: true }, { id: 'c', archived: false }]
  it('offers no archived projects', () => {
    expect(selectableProjects(projects, null).map(p => p.id)).toEqual(['a', 'c'])
  })
  it('keeps the current project even when archived, so its check mark stays', () => {
    expect(selectableProjects(projects, 'b').map(p => p.id)).toEqual(['a', 'b', 'c'])
  })
})
