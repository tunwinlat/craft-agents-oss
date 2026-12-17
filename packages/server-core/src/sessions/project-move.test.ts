import { describe, expect, it } from 'bun:test'
import { MAX_PROJECT_MOVE_SESSIONS } from '@craft-agent/shared/protocol'
import {
  checkProjectMove,
  planProjectMove,
  projectMoveDestination,
  projectMoveSelection,
  projectRestoreStates,
  type ProjectMoveNode,
} from './project-move.ts'

/** Ids the plan moves, with the marker each gets ('!' = kept apart from its parent) */
function moved(nodes: ProjectMoveNode[], selected: string[], destination: string | undefined): string[] {
  return planProjectMove(nodes, selected, destination).map(c => {
    expect(c.projectId).toBe(destination)
    return c.projectOverride ? `${c.id}!` : c.id
  })
}

describe('planProjectMove', () => {
  it('takes children and grandchildren along, whatever project they had, and nothing else', () => {
    const nodes: ProjectMoveNode[] = [
      { id: 'parent', projectId: 'app' },
      { id: 'child', listParentId: 'parent', projectId: 'app' },
      { id: 'unassigned', listParentId: 'parent' },
      { id: 'grandchild', listParentId: 'child', projectId: 'app' },
      { id: 'unrelated', projectId: 'app' },
    ]
    expect(moved(nodes, ['parent'], 'next')).toEqual(['parent', 'child', 'unassigned', 'grandchild'])
    expect(moved(nodes, ['parent'], undefined)).toEqual(['parent', 'child', 'grandchild'])
  })

  it('leaves a child that keeps its own project, with everything under it', () => {
    const nodes: ProjectMoveNode[] = [
      { id: 'parent', projectId: 'app' },
      { id: 'apart', listParentId: 'parent', projectId: 'docs', projectOverride: true },
      { id: 'under-apart', listParentId: 'apart', projectId: 'docs' },
      { id: 'no-project', listParentId: 'parent', projectOverride: true },
    ]
    expect(moved(nodes, ['parent'], 'next')).toEqual(['parent'])
  })

  it('treats a child in another project as kept apart when its header predates the marker', () => {
    const nodes: ProjectMoveNode[] = [
      { id: 'parent', projectId: 'app' },
      { id: 'legacy-apart', listParentId: 'parent', projectId: 'docs' },
      // Same project as where the walk started: follows, even under an unassigned parent
      { id: 'legacy-unassigned', listParentId: 'parent' },
      { id: 'legacy-grandchild', listParentId: 'legacy-unassigned', projectId: 'app' },
    ]
    expect(moved(nodes, ['parent'], 'next')).toEqual(['parent', 'legacy-unassigned', 'legacy-grandchild'])
  })

  it('takes back a kept-apart child already in the destination: the family converged', () => {
    const nodes: ProjectMoveNode[] = [
      { id: 'parent', projectId: 'app' },
      { id: 'apart', listParentId: 'parent', projectId: 'docs', projectOverride: true },
      { id: 'under-apart', listParentId: 'apart', projectId: 'docs' },
    ]
    // Only the marker changes on `apart`; `under-apart` is already in docs
    const plan = planProjectMove(nodes, ['parent'], 'docs')
    expect(plan).toEqual([
      { id: 'parent', projectId: 'docs', projectOverride: undefined },
      { id: 'apart', projectId: 'docs', projectOverride: undefined },
    ])
    // So the next move takes the whole family
    const after = nodes.map(n => ({ ...n, projectId: 'docs', projectOverride: undefined }))
    expect(moved(after, ['parent'], 'next')).toEqual(['parent', 'apart', 'under-apart'])
  })

  it('marks a selected chat that ends up apart from a parent that stays, and clears it when they meet again', () => {
    const nodes: ProjectMoveNode[] = [
      { id: 'parent', projectId: 'app' },
      { id: 'child', listParentId: 'parent', projectId: 'app' },
    ]
    expect(moved(nodes, ['child'], 'docs')).toEqual(['child!'])
    expect(moved(nodes, ['child'], undefined)).toEqual(['child!'])
    const apart: ProjectMoveNode[] = [nodes[0]!, { ...nodes[1]!, projectId: 'docs', projectOverride: true }]
    expect(moved(apart, ['child'], 'app')).toEqual(['child'])
  })

  it('moves selected chats with their parent as one family, kept-apart ones included', () => {
    const nodes: ProjectMoveNode[] = [
      { id: 'parent', projectId: 'app' },
      { id: 'apart', listParentId: 'parent', projectId: 'docs', projectOverride: true },
      { id: 'under-apart', listParentId: 'apart', projectId: 'docs' },
      { id: 'other-root' },
      { id: 'other-child', listParentId: 'other-root' },
    ]
    // Selection order (a selected child first) doesn't matter
    expect(moved(nodes, ['apart', 'parent', 'other-root'], 'next'))
      .toEqual(['apart', 'under-apart', 'parent', 'other-root', 'other-child'])
  })

  it('takes branches along with the chat they were branched from (the list nests them the same way)', () => {
    const nodes: ProjectMoveNode[] = [
      { id: 'source', projectId: 'app' },
      { id: 'branch', listParentId: 'source', projectId: 'app' },
      { id: 'branch-of-branch', listParentId: 'branch', projectId: 'app' },
    ]
    expect(moved(nodes, ['source'], 'next')).toEqual(['source', 'branch', 'branch-of-branch'])
  })

  it('ignores ids it was not given (unknown, or of another workspace) and leaves chats that keep their binding out', () => {
    const nodes: ProjectMoveNode[] = [
      { id: 'a', projectId: 'next' },
      { id: 'b', listParentId: 'missing-parent' },
    ]
    expect(moved(nodes, ['ghost', 'a', 'b'], 'next')).toEqual(['b'])
  })

  it('ends a walk through a loop of parents', () => {
    const nodes: ProjectMoveNode[] = [
      { id: 'c1', listParentId: 'c2' },
      { id: 'c2', listParentId: 'c1' },
      { id: 'self', listParentId: 'self' },
    ]
    expect(moved(nodes, ['c1', 'self'], 'next').sort()).toEqual(['c1', 'c2', 'self'])
  })
})

describe('project move input checks', () => {
  it('takes the command session first, then the additional ids, once each', () => {
    expect(projectMoveSelection('a', undefined)).toEqual(['a'])
    expect(projectMoveSelection('a', null)).toEqual(['a'])
    expect(projectMoveSelection('a', ['b', 'a', 'c', 'b'])).toEqual(['a', 'b', 'c'])
  })

  it('refuses anything but an array of ids (a string used to be spread into characters)', () => {
    expect(() => projectMoveSelection('a', 'bc')).toThrow('additionalSessionIds must be an array')
    expect(() => projectMoveSelection('a', ['b', 3])).toThrow('additionalSessionIds must be an array')
    expect(() => projectMoveSelection('a', ['b', ''])).toThrow('additionalSessionIds must be an array')
    expect(() => projectMoveSelection('a', { 0: 'b' })).toThrow('additionalSessionIds must be an array')
    expect(() => projectMoveSelection('', [])).toThrow('session id')
    expect(() => projectMoveSelection(undefined, [])).toThrow('session id')
  })

  it(`caps a command at ${MAX_PROJECT_MOVE_SESSIONS} chats`, () => {
    const ids = (n: number) => Array.from({ length: n }, (_, i) => `s${i}`)
    expect(projectMoveSelection('a', ids(MAX_PROJECT_MOVE_SESSIONS - 1))).toHaveLength(MAX_PROJECT_MOVE_SESSIONS)
    expect(() => projectMoveSelection('a', ids(MAX_PROJECT_MOVE_SESSIONS))).toThrow(`at most ${MAX_PROJECT_MOVE_SESSIONS}`)
  })

  it('takes a project id or null as the destination', () => {
    expect(projectMoveDestination('proj_1')).toBe('proj_1')
    expect(projectMoveDestination(null)).toBeNull()
    expect(() => projectMoveDestination(undefined)).toThrow('project id or null')
    expect(() => projectMoveDestination('')).toThrow('project id or null')
    expect(() => projectMoveDestination(['proj_1'])).toThrow('project id or null')
  })

  it('checks every restore entry', () => {
    const entry = { id: 'a', projectId: 'proj_1', projectOverride: true }
    expect(projectRestoreStates([entry, { id: 'b', projectId: null, projectOverride: false }])).toEqual([
      entry,
      { id: 'b', projectId: null, projectOverride: false },
    ])
    expect(() => projectRestoreStates('a')).toThrow('must be an array')
    expect(() => projectRestoreStates([{ ...entry, projectOverride: 'yes' }])).toThrow('boolean projectOverride')
    expect(() => projectRestoreStates([{ ...entry, projectId: undefined }])).toThrow('projectId (or null)')
    expect(() => projectRestoreStates([null])).toThrow('each entry')
    expect(() => projectRestoreStates(Array.from({ length: MAX_PROJECT_MOVE_SESSIONS + 1 }, () => entry))).toThrow('at most')
  })
})

describe('checkProjectMove: archived destination (P8)', () => {
  const projects: Record<string, { name: string; archivedAt?: number }> = {
    app: { name: 'App' },
    old: { name: 'Atlas', archivedAt: 5 },
  }
  const get = (id: string) => projects[id]
  const nodes: ProjectMoveNode[] = [
    { id: 'plain' },
    { id: 'inApp', projectId: 'app' },
    { id: 'inOld', projectId: 'old' },
  ]

  it('refuses a move into an archived project and says to restore it first', () => {
    const error = checkProjectMove(nodes, ['plain'], 'old', get)
    expect(error).toBe("Restore Atlas first. An archived project doesn't take new sessions.")
    expect(checkProjectMove(nodes, ['inApp'], 'old', get)).toMatch(/^Restore Atlas first/)
    // any one archived-bound chat in a multi-selection refuses the whole move
    expect(checkProjectMove(nodes, ['plain', 'inApp'], 'old', get)).toMatch(/^Restore Atlas first/)
  })

  it('allows a normal project, taking chats out of a project, and out of an archived one', () => {
    expect(checkProjectMove(nodes, ['plain'], 'app', get)).toBeUndefined()
    expect(checkProjectMove(nodes, ['inApp'], undefined, get)).toBeUndefined()
    expect(checkProjectMove(nodes, ['inOld'], undefined, get)).toBeUndefined()
    expect(checkProjectMove(nodes, ['inOld'], 'app', get)).toBeUndefined()
  })

  it('never refuses a move that changes nothing, even for an archived project', () => {
    expect(checkProjectMove(nodes, ['inOld'], 'old', get)).toBeUndefined()
    expect(checkProjectMove(nodes, ['unknown-id'], 'old', get)).toBeUndefined()
    expect(checkProjectMove(nodes, [], 'old', get)).toBeUndefined()
  })

  it('an unknown destination is left to the caller to report', () => {
    expect(checkProjectMove(nodes, ['plain'], 'missing', get)).toBeUndefined()
  })
})

describe('checkProjectMove: orchestrator and delegated work stay in their project (P6)', () => {
  const projects: Record<string, { name: string; mode?: 'standard' | 'orchestration'; orchestratorSessionId?: string }> = {
    atlas: { name: 'Atlas', mode: 'orchestration', orchestratorSessionId: 'orch' },
    plain: { name: 'Plain', mode: 'standard', orchestratorSessionId: 'old-orch' },
    other: { name: 'Other' },
  }
  const get = (id: string) => projects[id]
  const nodes: ProjectMoveNode[] = [
    { id: 'orch', projectId: 'atlas' },
    { id: 'lead', projectId: 'atlas', parentSessionId: 'orch', listParentId: 'orch', delegated: true },
    { id: 'member', projectId: 'atlas', parentSessionId: 'lead', listParentId: 'lead', delegated: true },
    { id: 'earlier', projectId: 'atlas' },
    { id: 'chat', projectId: 'plain' },
    { id: 'chat-team', projectId: 'plain', parentSessionId: 'chat', listParentId: 'chat', delegated: true },
    { id: 'old-orch', projectId: 'plain' },
    { id: 'apart', projectId: 'atlas', parentSessionId: 'orch', listParentId: 'orch', delegated: true, projectOverride: true },
    { id: 'strayed', projectId: 'other', parentSessionId: 'orch', listParentId: 'orch', delegated: true },
  ]

  it('refuses to move an orchestrator to another project or out of its project', () => {
    for (const destination of ['other', undefined]) {
      const error = checkProjectMove(nodes, ['orch'], destination, get)
      expect(error).toBe("This is the orchestrator chat of Atlas. It stays in the project: change the project's mode instead of moving it.")
    }
    // anywhere in a multi-selection
    expect(checkProjectMove(nodes, ['earlier', 'orch'], 'other', get)).toMatch(/orchestrator chat of Atlas/)
  })

  it('refuses to move delegated team and member sessions whose parent is in the same project', () => {
    for (const id of ['lead', 'member']) {
      expect(checkProjectMove(nodes, [id], 'other', get)).toMatch(/team work started from another session in Atlas/)
      expect(checkProjectMove(nodes, [id], undefined, get)).toMatch(/change the project's mode/)
    }
  })

  it('still lets a plain earlier session of an orchestration project move', () => {
    expect(checkProjectMove(nodes, ['earlier'], 'other', get)).toBeUndefined()
    expect(checkProjectMove(nodes, ['earlier'], undefined, get)).toBeUndefined()
  })

  it('after the project left orchestration its old orchestrator is a normal session again', () => {
    expect(checkProjectMove(nodes, ['old-orch'], 'other', get)).toBeUndefined()
  })

  it('delegated work in a standard project is refused when selected, but follows a parent that is moved', () => {
    expect(checkProjectMove(nodes, ['chat-team'], 'other', get)).toMatch(/team work started from another session in Plain/)
    // moving the parent chat takes its team sessions along (planProjectMove), and that is allowed
    expect(checkProjectMove(nodes, ['chat'], 'other', get)).toBeUndefined()
    expect(moved(nodes.filter(n => n.projectId === 'plain'), ['chat'], 'other')).toEqual(['chat', 'chat-team'])
  })

  it('does not hold delegated work whose parent is in another project, or whose parent is missing', () => {
    expect(checkProjectMove(nodes, ['strayed'], undefined, get)).toBeUndefined()
    expect(checkProjectMove([{ id: 'x', projectId: 'atlas', parentSessionId: 'gone', delegated: true }], ['x'], 'other', get)).toBeUndefined()
  })

  it('a move that leaves the session where it is changes nothing and is not refused', () => {
    expect(checkProjectMove(nodes, ['orch'], 'atlas', get)).toBeUndefined()
    expect(checkProjectMove(nodes, ['lead'], 'atlas', get)).toBeUndefined()
  })

  it('an unknown source project is not a reason to refuse', () => {
    expect(checkProjectMove([{ id: 's', projectId: 'deleted' }], ['s'], 'other', get)).toBeUndefined()
  })
})
