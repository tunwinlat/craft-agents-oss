import { expect, test } from 'bun:test'
import { MAPPED_VIEW_TEAM_IDLE_HIDE_MS } from '@craft-agent/shared/projects/types'
import type { AgentTeam, SessionDelegation } from '@craft-agent/shared/teams/types'
import type { SessionMeta } from '@/atoms/sessions'
import { buildStripModel } from '../orchestrator-console'
import {
  ASSIGNMENT_KEY_SEPARATOR, buildMappedTree, compareTeamNodes, filterInactiveTeams, isBranchActive, oneLine, snapshotStates, stateChanges,
  type MappedTeamNode,
} from '../mapped-tree'

const H = 60 * 60 * 1000
const NOW = 1_000 * H

const team = (slug: string, name: string, profiles: string[]): AgentTeam => ({
  slug, name, lead: profiles[0],
  profiles: profiles.map(id => ({ id, name: id[0]!.toUpperCase() + id.slice(1), role: `${id} role` })),
} as unknown as AgentTeam)
const TEAMS = [team('backend', 'Backend', ['lead', 'dev']), team('design', 'Design', ['lead', 'ux'])]

const mk = (id: string, extra: Partial<SessionMeta> = {}): SessionMeta => ({ id, workspaceId: 'w', projectId: 'p', ...extra })
const del = (kind: SessionDelegation['kind'], status: SessionDelegation['status'], startedAt: number, extra: Partial<SessionDelegation> = {}): SessionDelegation =>
  ({ kind, status, title: `task ${startedAt}`, task: 'do it', startedAt, updatedAt: startedAt, ...extra })
const ORCH = mk('orch', { name: 'Orchestrator' })
const lead = (id: string, slug: string, status: SessionDelegation['status'], at: number, extra: Partial<SessionMeta> = {}) =>
  mk(id, { parentSessionId: 'orch', team: { teamSlug: slug, profileId: 'lead' }, delegation: del('team', status, at), lastMessageAt: at, ...extra })
const member = (id: string, parent: string, slug: string, profile: string, status: SessionDelegation['status'], at: number, extra: Partial<SessionMeta> = {}) =>
  mk(id, { parentSessionId: parent, team: { teamSlug: slug, profileId: profile }, delegation: del('member', status, at), lastMessageAt: at, ...extra })

const build = (sessions: SessionMeta[], hasPendingPrompt?: (id: string) => boolean) =>
  buildMappedTree({ orchestrator: ORCH, sessions: [ORCH, ...sessions], teams: TEAMS, hasPendingPrompt })

const running = (id: string, slug: string, at: number, extra: Partial<SessionMeta> = {}) =>
  lead(id, slug, 'running', at, { isProcessing: true, ...extra })
const titled = (status: SessionDelegation['status'], at: number, title: string, extra: Partial<SessionDelegation> = {}) =>
  ({ delegation: del('team', status, at, { title, ...extra }) })

test('orchestrator → assignment nodes (one per lead session) → members (by profile id), names from the team config', () => {
  const tree = build([
    lead('b1', 'backend', 'running', NOW - 1 * H, { isProcessing: true }),
    member('b1m', 'b1', 'backend', 'dev', 'running', NOW - 1 * H, { isProcessing: true }),
    lead('d1', 'design', 'delivered', NOW - 3 * H),
  ])
  expect(tree.teams.map(t => [t.key, t.teamSlug, t.name, t.state])).toEqual([
    ['backend#b1', 'backend', 'Backend', 'working'],
    ['design#d1', 'design', 'Design', 'idle'],
  ])
  const be = tree.teams[0]!
  expect(be.members.map(m => [m.key, m.name, m.role, m.state])).toEqual([['dev', 'Dev', 'dev role', 'working']])
  expect(be.latestSessionId).toBe('b1')
  expect(be.currentTask).toBe(`task ${NOW - 1 * H}`)
  expect(tree.orchestrator).toMatchObject({ sessionId: 'orch', teamsWorking: 1, failed: 0 })
})

test('a team used again is one node per assignment: nothing folds, each keeps its own task and session', () => {
  const tree = build([
    lead('a', 'backend', 'delivered', NOW - 50 * H, titled('delivered', NOW - 50 * H, 'Task A')),
    lead('b', 'backend', 'delivered', NOW - 40 * H, titled('delivered', NOW - 40 * H, 'Task B')),
    lead('c', 'backend', 'delivered', NOW - 30 * H, titled('delivered', NOW - 30 * H, 'Task C')),
    lead('d', 'backend', 'delivered', NOW - 20 * H, titled('delivered', NOW - 20 * H, 'Task D')),
    running('e', 'backend', NOW - 1 * H, titled('running', NOW - 1 * H, 'Task E')),
  ])
  expect(tree.teams).toHaveLength(5)
  const byKey = new Map(tree.teams.map(t => [t.key, t]))
  expect([...byKey.keys()].sort()).toEqual(['backend#a', 'backend#b', 'backend#c', 'backend#d', 'backend#e'])
  for (const id of ['a', 'b', 'c', 'd', 'e']) {
    const n = byKey.get(`backend#${id}`)!
    expect([n.latestSessionId, n.currentTask, n.recent, n.moreTasks]).toEqual([id, `Task ${id.toUpperCase()}`, [], 0])
  }
})

test('states: failed shows the reason, needs-review and needs-input are distinct, stopped is not idle', () => {
  const tree = build([
    lead('f', 'backend', 'failed', NOW - 2 * H, { delegation: del('team', 'failed', NOW - 2 * H, { summary: 'build broke' }) }),
    lead('r', 'design', 'delivered', NOW - 2 * H, { sessionStatus: 'needs-review' }),
  ])
  const be = tree.teams.find(t => t.key === 'backend#f')!
  expect([be.state, be.currentTask]).toEqual(['failed', 'build broke'])
  const design = tree.teams.find(t => t.key === 'design#r')!
  expect([design.state, design.outcome]).toEqual(['needs-review', undefined])
  expect(build([lead('s', 'backend', 'stopped', NOW)]).teams[0]!.state).toBe('stopped')

  const blocked = build([lead('x', 'backend', 'running', NOW, { isProcessing: true })], id => id === 'x')
  expect(blocked.teams[0]!.state).toBe('needs-input')
  expect(blocked.orchestrator.needsInput).toBe(1)
})

test('a delivered assignment reads as delivered and keeps its task; failed, review and stopped keep their real state', () => {
  const tree = build([
    lead('ok', 'backend', 'delivered', NOW - 2 * H, titled('delivered', NOW - 2 * H, 'Ship the API')),
    lead('s', 'backend', 'stopped', NOW - 3 * H, titled('stopped', NOW - 3 * H, 'Half done')),
    lead('f', 'design', 'failed', NOW - 4 * H, titled('failed', NOW - 4 * H, 'Redo logo', { summary: 'no assets' })),
    lead('r', 'design', 'delivered', NOW - 5 * H, { sessionStatus: 'needs-review', ...titled('delivered', NOW - 5 * H, 'Review me') }),
    lead('w', 'ops', 'delivered', NOW - 6 * H, titled('delivered', NOW - 6 * H, 'Deploy')),
    member('wm', 'w', 'ops', 'dev', 'running', NOW - 1 * H, { isProcessing: true }),
  ])
  const n = (k: string) => tree.teams.find(t => t.key === k)!
  expect([n('backend#ok').state, n('backend#ok').outcome, n('backend#ok').currentTask]).toEqual(['idle', 'delivered', 'Ship the API'])
  expect([n('backend#s').state, n('backend#s').outcome, n('backend#s').currentTask]).toEqual(['stopped', undefined, 'Half done'])
  expect([n('design#f').state, n('design#f').outcome, n('design#f').currentTask]).toEqual(['failed', undefined, 'no assets'])
  expect([n('design#r').state, n('design#r').outcome, n('design#r').currentTask]).toEqual(['needs-review', undefined, 'Review me'])
  // a member still running lifts the node: it is working, not "delivered"
  expect([n('ops#w').state, n('ops#w').outcome]).toEqual(['working', undefined])
})

test('a member waiting on a prompt lifts its assignment; direct member delegations make a lead-less team node', () => {
  const tree = build([
    lead('b1', 'backend', 'running', NOW, { isProcessing: true }),
    member('b1m', 'b1', 'backend', 'dev', 'running', NOW, { isProcessing: true }),
    member('dm', 'orch', 'design', 'ux', 'delivered', NOW - 2 * H),
  ], id => id === 'b1m')
  expect(tree.teams.find(t => t.key === 'backend#b1')!.state).toBe('needs-input')
  const design = tree.teams.find(t => t.key === 'design')!
  expect(design.members.map(m => m.key)).toEqual(['ux'])
  expect(design.latestSessionId).toBe('dm')
  expect(design.outcome).toBeUndefined()
})

test('members sit under the lead that started them; one started by someone else joins the lead-less node', () => {
  const tree = build([
    running('b1', 'backend', NOW - 3 * H), running('b2', 'backend', NOW - 1 * H),
    lead('b0', 'backend', 'delivered', NOW - 9 * H),
    member('m1', 'b1', 'backend', 'dev', 'running', NOW - 3 * H, { isProcessing: true }),
    member('m2', 'b2', 'backend', 'dev', 'running', NOW - 1 * H, { isProcessing: true }),
    member('m0', 'b0', 'backend', 'dev', 'delivered', NOW - 9 * H),
    member('mx', 'orch', 'backend', 'lead', 'delivered', NOW - 2 * H),
  ])
  const n = (k: string) => tree.teams.find(t => t.key === k)!
  const sessionsOf = (node: MappedTeamNode) => Object.fromEntries(node.members.map(m => [m.key, [m.latestSessionId, m.recent.map(r => r.sessionId)]]))
  expect(sessionsOf(n('backend#b1'))).toEqual({ dev: ['m1', []] })
  expect(sessionsOf(n('backend#b2'))).toEqual({ dev: ['m2', []] })
  expect(sessionsOf(n('backend#b0'))).toEqual({ dev: ['m0', ['m0']] })
  expect(sessionsOf(n('backend'))).toEqual({ lead: ['mx', ['mx']] })
  expect(n('backend#b2').running).toBe(true)
  expect(n('backend').running).toBe(false)
})

test('direct member delegations without a lead session share one node per team, also the unassigned ones', () => {
  const tree = build([
    member('dm1', 'orch', 'backend', 'dev', 'running', NOW - 2 * H, { isProcessing: true }),
    member('dm2', 'orch', 'backend', 'lead', 'running', NOW - 1 * H, { isProcessing: true }),
    member('u1', 'orch', '', 'x', 'running', NOW - 1 * H, { isProcessing: true, team: undefined }),
    member('u2', 'orch', '', 'y', 'running', NOW - 1 * H, { isProcessing: true, team: undefined }),
  ])
  expect(tree.teams.map(t => t.key).sort()).toEqual(['', 'backend'])
  expect(tree.teams.find(t => t.key === 'backend')!.members).toHaveLength(2)
  expect(tree.teams.find(t => t.key === '')!.unassigned).toBe(true)
  expect(tree.teams.every(t => t.startedAt > 0 && Number.isFinite(t.startedAt))).toBe(true)
})

test('unassigned leads are per-lead nodes keyed by the bare lead id after the separator', () => {
  const noTeam = (id: string, at: number) => mk(id, { parentSessionId: 'orch', delegation: del('team', 'delivered', at), lastMessageAt: at })
  const tree = build([noTeam('u1', NOW - 3 * H), noTeam('u2', NOW - 2 * H)])
  expect(tree.teams.map(t => [t.key, t.teamSlug, t.unassigned]).sort()).toEqual([['#u1', '', true], ['#u2', '', true]])
})

test('S9: private, hidden, archived and foreign-project sessions never appear (even when their parent link is intact)', () => {
  const tree = build([
    lead('ok', 'backend', 'delivered', NOW - H),
    lead('priv', 'design', 'running', NOW, { isPrivate: true, isProcessing: true }),
    member('privChild', 'priv', 'design', 'ux', 'running', NOW),
    lead('hid', 'design', 'running', NOW, { hidden: true }),
    lead('arch', 'design', 'delivered', NOW, { isArchived: true }),
    lead('other', 'design', 'delivered', NOW, { projectId: 'other' }),
  ])
  expect(tree.teams.map(t => t.key)).toEqual(['backend#ok'])
  expect(JSON.stringify(tree)).not.toContain('priv')
  expect(tree.orchestrator.teamsWorking).toBe(0)
})

test('child-authored text stays data: markup is kept literally, newlines collapse, long text is cut', () => {
  const evil = '<img src=x onerror=alert(1)>\n\n**bold** [x](javascript:alert(1))'
  const t = build([lead('e', 'backend', 'running', NOW, { isProcessing: true, delegation: del('team', 'running', NOW, { title: evil }) })]).teams[0]!
  expect(t.currentTask).toBe('<img src=x onerror=alert(1)> **bold** [x](javascript:alert(1))')
  expect(oneLine('a'.repeat(200))).toHaveLength(80)
  expect(oneLine('a'.repeat(200)).endsWith('…')).toBe(true)
  expect(oneLine('short  text')).toBe('short text')
})

// ── The 24h rule, per assignment ─────────────────────────────────────────────

test('24h rule: hides an assignment idle >24h, keeps recent ones and the boundary', () => {
  const tree = build([lead('old', 'backend', 'delivered', NOW - 25 * H), lead('new', 'design', 'delivered', NOW - 23 * H)])
  const { visible, hidden } = filterInactiveTeams(tree, NOW)
  expect(visible.map(t => t.key)).toEqual(['design#new'])
  expect(hidden.map(t => t.key)).toEqual(['backend#old'])
  const edge = build([lead('e', 'backend', 'delivered', NOW - MAPPED_VIEW_TEAM_IDLE_HIDE_MS)])
  expect(filterInactiveTeams(edge, NOW).visible).toHaveLength(1) // exactly 24h is not "longer than"
})

test('24h rule is per assignment: an old delivered node hides while a newer one of the same team stays', () => {
  const tree = build([lead('old', 'backend', 'delivered', NOW - 30 * H), lead('new', 'backend', 'delivered', NOW - 2 * H)])
  const { visible, hidden } = filterInactiveTeams(tree, NOW)
  expect(visible.map(t => t.key)).toEqual(['backend#new'])
  expect(hidden.map(t => t.key)).toEqual(['backend#old'])
  // a node's own members count towards its own activity only
  const withMember = build([
    lead('a', 'backend', 'delivered', NOW - 30 * H), lead('b', 'backend', 'delivered', NOW - 30 * H),
    member('mb', 'b', 'backend', 'dev', 'delivered', NOW - 3 * H),
  ])
  const split = filterInactiveTeams(withMember, NOW)
  expect([split.visible.map(t => t.key), split.hidden.map(t => t.key)]).toEqual([['backend#b'], ['backend#a']])
})

test('24h rule: running work, failures, reviews and blocked prompts are never hidden, however old', () => {
  const sessions = [
    lead('run', 'backend', 'running', NOW - 30 * H, { isProcessing: true }),
    lead('fail', 'design', 'failed', NOW - 30 * H),
  ]
  expect(filterInactiveTeams(build(sessions), NOW).hidden).toEqual([])
  const review = build([lead('r', 'backend', 'delivered', NOW - 30 * H, { sessionStatus: 'needs-review' })])
  expect(filterInactiveTeams(review, NOW).hidden).toEqual([])
  const input = build([lead('i', 'backend', 'delivered', NOW - 30 * H)], id => id === 'i')
  expect(filterInactiveTeams(input, NOW).hidden).toEqual([])
  // a failed node is its own node: a later successful one beside it doesn't hide it
  const failedBeside = build([lead('f', 'backend', 'failed', NOW - 40 * H), lead('ok', 'backend', 'delivered', NOW - 30 * H)])
  const split = filterInactiveTeams(failedBeside, NOW)
  expect([split.visible.map(t => t.key), split.hidden.map(t => t.key)]).toEqual([['backend#f'], ['backend#ok']])
  // an unresolved member failure keeps its assignment
  const memberFail = build([lead('l', 'backend', 'delivered', NOW - 30 * H), member('m', 'l', 'backend', 'dev', 'failed', NOW - 30 * H)])
  expect(filterInactiveTeams(memberFail, NOW).hidden).toEqual([])
})

test('24h rule: a reused team gets a new node; the old one ages out on its own, nothing folds back', () => {
  const before = build([lead('old', 'backend', 'delivered', NOW - 30 * H)])
  expect(filterInactiveTeams(before, NOW).hidden.map(t => t.key)).toEqual(['backend#old'])
  const after = build([lead('old', 'backend', 'delivered', NOW - 30 * H), running('new', 'backend', NOW - 60_000)])
  const { visible, hidden } = filterInactiveTeams(after, NOW)
  expect(hidden.map(t => t.key)).toEqual(['backend#old'])
  expect(visible.map(t => [t.key, t.latestSessionId, t.recent])).toEqual([['backend#new', 'new', []]])
})

test('no delegations: orchestrator alone', () => {
  const tree = build([])
  expect(tree.teams).toEqual([])
  expect(tree.orchestrator.state).toBe('idle')
})

// ── Badge numbering ──────────────────────────────────────────────────────────

test('badge n/N: start order, oldest = 1, only when the team has two or more visible nodes', () => {
  const tree = build([
    lead('c', 'backend', 'delivered', NOW - 1 * H), running('a', 'backend', NOW - 3 * H), lead('b', 'backend', 'delivered', NOW - 2 * H),
    lead('d1', 'design', 'delivered', NOW - 1 * H),
  ])
  expect(tree.teams.every(t => t.assignment === undefined)).toBe(true) // numbering is the filter's job
  const { visible } = filterInactiveTeams(tree, NOW)
  const badge = (k: string) => visible.find(t => t.key === k)!.assignment
  expect(badge('backend#a')).toEqual({ index: 1, total: 3 })
  expect(badge('backend#b')).toEqual({ index: 2, total: 3 })
  expect(badge('backend#c')).toEqual({ index: 3, total: 3 })
  expect(badge('design#d1')).toBeUndefined()
})

test('badge n/N numbers the visible nodes only: a hidden one gets none and the rest renumber', () => {
  const tree = build([lead('a', 'backend', 'delivered', NOW - 30 * H), lead('b', 'backend', 'delivered', NOW - 5 * H), lead('c', 'backend', 'delivered', NOW - 2 * H)])
  const { visible, hidden } = filterInactiveTeams(tree, NOW)
  expect(visible.map(t => [t.key, t.assignment])).toEqual([['backend#c', { index: 2, total: 2 }], ['backend#b', { index: 1, total: 2 }]])
  expect(hidden.map(t => [t.key, t.assignment])).toEqual([['backend#a', undefined]])
  // with only one left visible there is no badge at all
  const lone = filterInactiveTeams(build([lead('a', 'backend', 'delivered', NOW - 30 * H), lead('b', 'backend', 'delivered', NOW - 5 * H)]), NOW)
  expect(lone.visible.map(t => t.assignment)).toEqual([undefined])
})

test('badge n/N does not mix teams, and filtering never mutates the tree', () => {
  const tree = build([running('a', 'backend', NOW - 3 * H), running('d', 'design', NOW - 2 * H), running('b', 'backend', NOW - 1 * H)])
  const { visible } = filterInactiveTeams(tree, NOW)
  expect(visible.map(t => [t.key, t.assignment])).toEqual([
    ['backend#a', { index: 1, total: 2 }], ['design#d', undefined], ['backend#b', { index: 2, total: 2 }],
  ])
  expect(tree.teams.every(t => t.assignment === undefined)).toBe(true)
})

// ── One display order ────────────────────────────────────────────────────────

test('order: attention (input, failed, review; oldest start first), then running (oldest start first), then finished (newest activity first)', () => {
  const tree = build([
    lead('fin-old', 'backend', 'delivered', NOW - 9 * H, { lastMessageAt: NOW - 9 * H }),
    lead('fin-new', 'backend', 'delivered', NOW - 8 * H, { lastMessageAt: NOW - 1 * H }),
    lead('stop', 'ops', 'stopped', NOW - 7 * H, { lastMessageAt: NOW - 2 * H }),
    running('run-new', 'backend', NOW - 1 * H, { lastMessageAt: NOW }),
    running('run-old', 'design', NOW - 6 * H, { lastMessageAt: NOW - 6 * H }),
    lead('rev', 'design', 'delivered', NOW - 5 * H, { sessionStatus: 'needs-review' }),
    lead('fail-new', 'ops', 'failed', NOW - 2 * H),
    lead('fail-old', 'ops', 'failed', NOW - 4 * H),
    running('inp', 'design', NOW - 3 * H),
  ], id => id === 'inp')
  expect(tree.teams.map(t => t.latestSessionId)).toEqual([
    'inp', 'fail-old', 'fail-new', 'rev', 'run-old', 'run-new', 'fin-new', 'stop', 'fin-old',
  ])
})

test('order: a node working with a failed member counts as attention; running order ignores activity', () => {
  const tree = build([
    running('a', 'backend', NOW - 5 * H, { lastMessageAt: NOW }),
    running('b', 'design', NOW - 6 * H, { lastMessageAt: NOW - 5 * H }),
    running('c', 'ops', NOW - 2 * H),
    member('cm', 'c', 'ops', 'dev', 'failed', NOW - 1 * H),
  ])
  // c waits on the user (its member failed) and goes first; b started before a, whatever their activity
  expect(tree.teams.map(t => t.latestSessionId)).toEqual(['c', 'b', 'a'])
  // the order is a plain comparator: sorting any permutation gives the same result
  expect([...tree.teams].reverse().sort(compareTeamNodes).map(t => t.latestSessionId)).toEqual(['c', 'b', 'a'])
})

test('order: siblings of one team are not kept together', () => {
  const tree = build([
    running('b1', 'backend', NOW - 5 * H), running('d1', 'design', NOW - 4 * H), running('b2', 'backend', NOW - 3 * H),
  ])
  expect(tree.teams.map(t => t.key)).toEqual(['backend#b1', 'design#d1', 'backend#b2'])
})

// ── Counters ─────────────────────────────────────────────────────────────────

test('counters count assignments once each: a delivered one adds nothing, several of one team add up', () => {
  const tree = build([
    running('r1', 'backend', NOW - 5 * H), running('r2', 'backend', NOW - 4 * H),
    lead('f1', 'backend', 'failed', NOW - 3 * H),
    lead('v1', 'backend', 'delivered', NOW - 2 * H), lead('v2', 'backend', 'delivered', NOW - 1 * H),
    lead('rv', 'backend', 'delivered', NOW - 6 * H, { sessionStatus: 'needs-review' }),
    member('f1m', 'f1', 'backend', 'dev', 'failed', NOW - 3 * H),
  ])
  expect(tree.orchestrator).toMatchObject({ teamsWorking: 2, failed: 1, needsReview: 1, needsInput: 0 })
  const strip = buildStripModel(tree, NOW)
  expect(strip.all).toHaveLength(6)
  expect([strip.working, strip.attention]).toEqual([2, 2])
  // only delivered work left: nothing counts
  const quiet = build([lead('v1', 'backend', 'delivered', NOW - 2 * H), lead('v2', 'backend', 'delivered', NOW - 1 * H)])
  expect(quiet.orchestrator).toMatchObject({ teamsWorking: 0, failed: 0, needsReview: 0, needsInput: 0 })
  expect(buildStripModel(quiet, NOW)).toMatchObject({ working: 0, attention: 0, empty: false })
})

// ── Live-region announcements ────────────────────────────────────────────────

const visibleOf = (sessions: SessionMeta[], now = NOW, hasPendingPrompt?: (id: string) => boolean) =>
  filterInactiveTeams(build(sessions, hasPendingPrompt), now).visible
const snap = (sessions: SessionMeta[], now = NOW) => snapshotStates(visibleOf(sessions, now))

test('live region: only state changes are announced, never the first render', () => {
  const a = snap([running('l', 'backend', NOW)])
  expect(stateChanges(undefined, a)).toEqual([])
  const b = snap([lead('l', 'backend', 'delivered', NOW), running('m', 'design', NOW)])
  // the changes come in display order: the running node first, the delivered one after it
  expect(stateChanges(a, b)).toEqual([
    { key: 'team:design#m', name: 'Design', state: 'working' },
    { key: 'team:backend#l', name: 'Backend', state: 'idle', outcome: 'delivered' },
  ])
  expect(stateChanges(b, b)).toEqual([])
})

test('a node going working → delivered is announced exactly once; later snapshots repeat nothing', () => {
  const working = snap([running('l', 'backend', NOW - H)])
  const delivered = snap([lead('l', 'backend', 'delivered', NOW - H)])
  expect(stateChanges(working, delivered)).toEqual([{ key: 'team:backend#l', name: 'Backend', state: 'idle', outcome: 'delivered' }])
  expect(stateChanges(delivered, snap([lead('l', 'backend', 'delivered', NOW - H)]))).toEqual([])
  // still the same node a few hours later
  expect(stateChanges(delivered, snap([lead('l', 'backend', 'delivered', NOW - H)], NOW + 5 * H))).toEqual([])
})

test('a finished node that is new to the snapshot (delivered, idle, stopped-then-idle) is not announced; a new failure is', () => {
  const before = snap([running('l', 'backend', NOW - H)])
  const next = snap([running('l', 'backend', NOW - H), lead('v', 'backend', 'delivered', NOW - 2 * H), lead('f', 'design', 'failed', NOW - 2 * H)])
  expect(stateChanges(before, next).map(c => c.key)).toEqual(['team:design#f'])
})

test('a reorder, a renumbered badge or a node hiding announces nothing', () => {
  const sessions = (lNow: number) => [
    lead('a', 'backend', 'delivered', NOW - 20 * H, { lastMessageAt: NOW - 20 * H }),
    lead('b', 'backend', 'delivered', NOW - 10 * H, { lastMessageAt: lNow }),
    running('c', 'backend', NOW - 1 * H),
  ]
  const first = snap(sessions(NOW - 9 * H))
  // b gets newer activity: the finished nodes swap places
  expect(stateChanges(first, snap(sessions(NOW - 1 * H)))).toEqual([])
  // 6h later `a` has been idle for >24h and hides: `b` and `c` renumber, nobody is announced
  const later = NOW + 6 * H
  const afterHide = snap([sessions(NOW - 9 * H)[0]!, sessions(NOW - 9 * H)[1]!, running('c', 'backend', NOW - 1 * H)], later)
  expect(snapshotStates(visibleOf(sessions(NOW - 9 * H), later)).has('team:backend#a')).toBe(false)
  expect(stateChanges(first, afterHide)).toEqual([])
  expect([...afterHide.keys()].sort()).toEqual(['team:backend#b', 'team:backend#c'])
})

test('node keys are stable for the whole life of an assignment (the oldest key does not move when another finishes or hides)', () => {
  const keys = (sessions: SessionMeta[]) => build(sessions).teams.map(t => t.key).sort()
  const both = keys([running('a', 'backend', NOW - 3 * H), running('b', 'backend', NOW - 1 * H)])
  const aDone = keys([lead('a', 'backend', 'delivered', NOW - 3 * H), running('b', 'backend', NOW - 1 * H)])
  expect(both).toEqual(['backend#a', 'backend#b'])
  expect(aDone).toEqual(both)
  // the same for the live region: finishing the oldest announces only its own change
  const one = snap([running('a', 'backend', NOW - 3 * H), running('b', 'backend', NOW - 1 * H)])
  const two = snap([lead('a', 'backend', 'delivered', NOW - 3 * H), running('b', 'backend', NOW - 1 * H)])
  expect(stateChanges(one, two)).toEqual([{ key: 'team:backend#a', name: 'Backend', state: 'idle', outcome: 'delivered', assignment: { index: 1, total: 2 } }])
})

test('keys stay unique across teams, members and snapshot keys; a member key belongs to its node', () => {
  const sessions = [
    running('b1', 'backend', NOW - 3 * H), running('b2', 'backend', NOW - 1 * H),
    running('d1', 'design', NOW - 2 * H), running('d2', 'design', NOW - 1 * H),
    member('m1', 'b1', 'backend', 'dev', 'running', NOW - 3 * H, { isProcessing: true }),
    member('m2', 'b2', 'backend', 'dev', 'running', NOW - 1 * H, { isProcessing: true }),
  ]
  const tree = build(sessions)
  const teamKeys = tree.teams.map(t => t.key)
  expect(new Set(teamKeys).size).toBe(teamKeys.length)
  const snapshot = snapshotStates(tree.teams)
  expect(snapshot.size).toBe(tree.teams.length + tree.teams.reduce((n, t) => n + t.members.length, 0))
  expect(snapshot.has('member:backend#b1:dev')).toBe(true)
  expect(snapshot.has('member:backend#b2:dev')).toBe(true)
  // team slugs can't contain the separator, so an assignment node never shadows a team's direct node
  for (const t of tree.teams) expect(t.teamSlug.includes(ASSIGNMENT_KEY_SEPARATOR)).toBe(false)
})

test('snapshot entries carry the badge of a team node (text only), and members never carry one', () => {
  const visible = visibleOf([
    running('a', 'backend', NOW - 3 * H), running('b', 'backend', NOW - 1 * H),
    member('m', 'b', 'backend', 'dev', 'running', NOW - 1 * H, { isProcessing: true }),
  ])
  const snapshot = snapshotStates(visible)
  expect(snapshot.get('team:backend#a')!.assignment).toEqual({ index: 1, total: 2 })
  expect(snapshot.get('member:backend#b:dev')!.assignment).toBeUndefined()
  expect(stateChanges(new Map(), snapshot).find(c => c.key === 'member:backend#b:dev')).toEqual({ key: 'member:backend#b:dev', name: 'Dev', state: 'working' })
})

test('active branch: a working node, and a team while any of its members runs; idle/failed/review are not', () => {
  const tree = build([
    lead('b1', 'backend', 'delivered', NOW - 2 * H),
    member('b1m', 'b1', 'backend', 'dev', 'running', NOW - 1 * H, { isProcessing: true }),
    lead('d1', 'design', 'failed', NOW - 2 * H),
    lead('x1', 'ops', 'delivered', NOW - 2 * H),
  ])
  const by = (k: string) => tree.teams.find(t => t.key === k)!
  expect(isBranchActive(by('backend#b1'))).toBe(true)
  expect(isBranchActive(by('backend#b1').members[0]!)).toBe(true)
  expect(isBranchActive(by('design#d1'))).toBe(false)
  expect(isBranchActive(by('ops#x1'))).toBe(false)
})

// ── Verification additions: edge cases around members, direct nodes and the 24h boundary ──────────

test('stateChanges: a delivered outcome appearing on an unchanged state is itself a change; a vanished one too', () => {
  const entry = (outcome?: 'delivered') => new Map([['team:backend#l', { name: 'Backend', state: 'idle' as const, ...(outcome ? { outcome } : {}) }]])
  expect(stateChanges(entry(), entry('delivered'))).toEqual([{ key: 'team:backend#l', name: 'Backend', state: 'idle', outcome: 'delivered' }])
  expect(stateChanges(entry('delivered'), entry())).toEqual([{ key: 'team:backend#l', name: 'Backend', state: 'idle' }])
  expect(stateChanges(entry('delivered'), entry('delivered'))).toEqual([])
})

test('24h rule: one millisecond past the boundary hides a finished node, and its own running or blocked member keeps it', () => {
  const justPast = build([lead('p', 'backend', 'delivered', NOW - MAPPED_VIEW_TEAM_IDLE_HIDE_MS - 1)])
  expect(filterInactiveTeams(justPast, NOW).hidden.map(t => t.key)).toEqual(['backend#p'])
  const oldLead = (extra: SessionMeta[], prompt?: (id: string) => boolean) =>
    filterInactiveTeams(build([lead('l', 'backend', 'delivered', NOW - 40 * H), ...extra], prompt), NOW)
  // a member that is still running keeps its (old, delivered) lead on the map, shown as Working
  const run = oldLead([member('m', 'l', 'backend', 'dev', 'running', NOW - 40 * H, { isProcessing: true })])
  expect(run.hidden).toEqual([])
  expect([run.visible[0]!.state, run.visible[0]!.outcome]).toEqual(['working', undefined])
  // a member blocked on a prompt does too
  const blocked = oldLead([member('m', 'l', 'backend', 'dev', 'running', NOW - 40 * H)], id => id === 'm')
  expect(blocked.hidden).toEqual([])
  expect(blocked.visible[0]!.state).toBe('needs-input')
  // a delivered member under an old delivered lead does not
  expect(oldLead([member('m', 'l', 'backend', 'dev', 'delivered', NOW - 40 * H)]).hidden.map(t => t.key)).toEqual(['backend#l'])
})

test('a team with direct member delegations and one lead: two nodes, numbered together, each with its own session and counters', () => {
  const tree = build([
    lead('l', 'backend', 'delivered', NOW - 3 * H),
    member('lm', 'l', 'backend', 'dev', 'delivered', NOW - 3 * H),
    member('d1', 'orch', 'backend', 'dev', 'running', NOW - 2 * H, { isProcessing: true }),
    member('d2', 'orch', 'backend', 'lead', 'delivered', NOW - 1 * H),
  ])
  expect(tree.teams.map(t => t.key).sort()).toEqual(['backend', 'backend#l'])
  const direct = tree.teams.find(t => t.key === 'backend')!
  const assigned = tree.teams.find(t => t.key === 'backend#l')!
  expect([assigned.state, assigned.outcome, assigned.latestSessionId, assigned.members.map(m => m.latestSessionId)]).toEqual(['idle', 'delivered', 'l', ['lm']])
  // the lead-less node never claims "Delivered" (there is no lead to deliver) and opens its newest member
  expect([direct.state, direct.outcome, direct.latestSessionId, direct.members.map(m => m.key).sort()]).toEqual(['working', undefined, 'd2', ['dev', 'lead']])
  expect(tree.orchestrator).toMatchObject({ teamsWorking: 1, failed: 0, needsReview: 0, needsInput: 0 })
  const { visible } = filterInactiveTeams(tree, NOW)
  expect(visible.map(t => [t.key, t.assignment])).toEqual([['backend', { index: 2, total: 2 }], ['backend#l', { index: 1, total: 2 }]])
  const strip = buildStripModel(tree, NOW)
  expect([strip.working, strip.attention]).toEqual([1, 0])
})

test('a member finishing under a delivered lead: the node goes Working → Delivered and the member Working → Idle, each announced once', () => {
  const sessions = (memberRunning: boolean) => [
    lead('l', 'backend', 'delivered', NOW - 5 * H),
    member('m', 'l', 'backend', 'dev', memberRunning ? 'running' : 'delivered', NOW - H, memberRunning ? { isProcessing: true } : {}),
  ]
  const during = snap(sessions(true))
  expect(during.get('team:backend#l')).toMatchObject({ state: 'working' })
  expect(during.get('team:backend#l')!.outcome).toBeUndefined()
  const after = snap(sessions(false))
  expect(stateChanges(during, after)).toEqual([
    { key: 'team:backend#l', name: 'Backend', state: 'idle', outcome: 'delivered' },
    { key: 'member:backend#l:dev', name: 'Dev', state: 'idle' },
  ])
  expect(stateChanges(after, snap(sessions(false)))).toEqual([])
})
