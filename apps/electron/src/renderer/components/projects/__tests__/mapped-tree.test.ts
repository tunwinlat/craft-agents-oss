import { describe, expect, test } from 'bun:test'
import { MAPPED_VIEW_TEAM_IDLE_HIDE_MS } from '@craft-agent/shared/projects/types'
import type { AgentTeam, SessionDelegation } from '@craft-agent/shared/teams/types'
import type { SessionMeta } from '@/atoms/sessions'
import { buildStripModel } from '../orchestrator-console'
import type { CostMeta, CostRollup } from '@craft-agent/shared/teams/cost'
import {
  ASSIGNMENT_KEY_SEPARATOR, buildMappedTree, costDisplay, filterInactiveTeams, isBranchActive, MAX_RUNNING_WORKER_NODES, oneLine,
  summarizeWorkers, visibleWorkers, type MappedMemberNode,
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

test('orchestrator → teams (by slug) → members (by profile id), names from the team config', () => {
  const tree = build([
    lead('b1', 'backend', 'running', NOW - 1 * H, { isProcessing: true }),
    member('b1m', 'b1', 'backend', 'dev', 'running', NOW - 1 * H, { isProcessing: true }),
    lead('d1', 'design', 'delivered', NOW - 3 * H),
  ])
  expect(tree.teams.map(t => [t.key, t.name, t.state])).toEqual([['backend', 'Backend', 'working'], ['design', 'Design', 'idle']])
  const be = tree.teams[0]!
  expect(be.members.map(m => [m.key, m.name, m.role, m.state])).toEqual([['dev', 'Dev', 'dev role', 'working']])
  expect(be.latestSessionId).toBe('b1')
  expect(be.currentTask).toBe(`task ${NOW - 1 * H}`)
  expect(tree.orchestrator).toMatchObject({ sessionId: 'orch', teamsWorking: 1, failed: 0 })
})

test('a team reused over time is one node with its history: current task + up to 3 recent, newest first', () => {
  const tree = build([
    lead('a', 'backend', 'delivered', NOW - 50 * H), lead('b', 'backend', 'delivered', NOW - 40 * H),
    lead('c', 'backend', 'delivered', NOW - 30 * H), lead('d', 'backend', 'delivered', NOW - 20 * H),
    lead('e', 'backend', 'running', NOW - 1 * H, { isProcessing: true }),
  ])
  expect(tree.teams).toHaveLength(1)
  const t = tree.teams[0]!
  expect(t.latestSessionId).toBe('e')
  expect(t.recent.map(r => r.sessionId)).toEqual(['d', 'c', 'b'])
  expect(t.moreTasks).toBe(1)
  // idle node: its newest session is listed in recent, no current task
  const idle = build([lead('a', 'backend', 'delivered', NOW - 5 * H), lead('b', 'backend', 'delivered', NOW - 6 * H)]).teams[0]!
  expect(idle.currentTask).toBeUndefined()
  expect(idle.recent.map(r => r.sessionId)).toEqual(['a', 'b'])
})

test('states: failed shows the reason, needs-review and needs-input are distinct, stopped is not idle', () => {
  const tree = build([
    lead('f', 'backend', 'failed', NOW - 2 * H, { delegation: del('team', 'failed', NOW - 2 * H, { summary: 'build broke' }) }),
    lead('r', 'design', 'delivered', NOW - 2 * H, { sessionStatus: 'needs-review' }),
  ])
  const be = tree.teams.find(t => t.key === 'backend')!
  expect([be.state, be.currentTask]).toEqual(['failed', 'build broke'])
  expect(tree.teams.find(t => t.key === 'design')!.state).toBe('needs-review')
  expect(build([lead('s', 'backend', 'stopped', NOW)]).teams[0]!.state).toBe('stopped')

  const blocked = build([lead('x', 'backend', 'running', NOW, { isProcessing: true })], id => id === 'x')
  expect(blocked.teams[0]!.state).toBe('needs-input')
  expect(blocked.orchestrator.needsInput).toBe(1)
})

test('a member waiting on a prompt lifts its team; direct member delegations make a team node without leads', () => {
  const tree = build([
    lead('b1', 'backend', 'running', NOW, { isProcessing: true }),
    member('b1m', 'b1', 'backend', 'dev', 'running', NOW, { isProcessing: true }),
    member('dm', 'orch', 'design', 'ux', 'delivered', NOW - 2 * H),
  ], id => id === 'b1m')
  expect(tree.teams.find(t => t.key === 'backend')!.state).toBe('needs-input')
  const design = tree.teams.find(t => t.key === 'design')!
  expect(design.members.map(m => m.key)).toEqual(['ux'])
  expect(design.latestSessionId).toBe('dm')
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
  expect(tree.teams.map(t => t.key)).toEqual(['backend'])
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

test('24h rule: hides a team idle >24h, keeps recent ones and the boundary', () => {
  const tree = build([lead('old', 'backend', 'delivered', NOW - 25 * H), lead('new', 'design', 'delivered', NOW - 23 * H)])
  const { visible, hidden } = filterInactiveTeams(tree, NOW)
  expect(visible.map(t => t.key)).toEqual(['design'])
  expect(hidden.map(t => t.key)).toEqual(['backend'])
  const edge = build([lead('e', 'backend', 'delivered', NOW - MAPPED_VIEW_TEAM_IDLE_HIDE_MS)])
  expect(filterInactiveTeams(edge, NOW).visible).toHaveLength(1) // exactly 24h is not "longer than"
})

test('24h rule: running work, failures, reviews and blocked prompts are exempt', () => {
  const sessions = [
    lead('run', 'backend', 'running', NOW - 30 * H, { isProcessing: true }),
    lead('fail', 'design', 'failed', NOW - 30 * H),
  ]
  expect(filterInactiveTeams(build(sessions), NOW).hidden).toEqual([])
  const review = build([lead('r', 'backend', 'delivered', NOW - 30 * H, { sessionStatus: 'needs-review' })])
  expect(filterInactiveTeams(review, NOW).hidden).toEqual([])
  const input = build([lead('i', 'backend', 'delivered', NOW - 30 * H)], id => id === 'i')
  expect(filterInactiveTeams(input, NOW).hidden).toEqual([])
  // a failure that a later successful task superseded no longer pins the team
  const healed = build([lead('f', 'backend', 'failed', NOW - 40 * H), lead('ok', 'backend', 'delivered', NOW - 30 * H)])
  expect(filterInactiveTeams(healed, NOW).hidden.map(t => t.key)).toEqual(['backend'])
  // an unresolved member failure keeps the team
  const memberFail = build([lead('l', 'backend', 'delivered', NOW - 30 * H), member('m', 'l', 'backend', 'dev', 'failed', NOW - 30 * H)])
  expect(filterInactiveTeams(memberFail, NOW).hidden).toEqual([])
})

test('24h rule: a team reused after 30h reappears with its earlier tasks intact', () => {
  const before = build([lead('old', 'backend', 'delivered', NOW - 30 * H)])
  expect(filterInactiveTeams(before, NOW).hidden.map(t => t.key)).toEqual(['backend'])
  const after = build([lead('old', 'backend', 'delivered', NOW - 30 * H), lead('new', 'backend', 'running', NOW - 60_000, { isProcessing: true })])
  const { visible, hidden } = filterInactiveTeams(after, NOW)
  expect(hidden).toEqual([])
  expect(visible[0]!.latestSessionId).toBe('new')
  expect(visible[0]!.recent.map(r => r.sessionId)).toEqual(['old'])
  // and also once the new task finished, within the next 24h
  const done = build([lead('old', 'backend', 'delivered', NOW - 30 * H), lead('new', 'backend', 'delivered', NOW - 2 * H)])
  expect(filterInactiveTeams(done, NOW).visible).toHaveLength(1)
})

test('no delegations: orchestrator alone', () => {
  const tree = build([])
  expect(tree.teams).toEqual([])
  expect(tree.orchestrator.state).toBe('idle')
})

import { snapshotStates, stateChanges } from '../mapped-tree'

test('live region: only state changes are announced, never the first render', () => {
  const a = snapshotStates(build([lead('l', 'backend', 'running', NOW, { isProcessing: true })]).teams)
  expect(stateChanges(undefined, a)).toEqual([])
  const b = snapshotStates(build([lead('l', 'backend', 'delivered', NOW), lead('m', 'design', 'running', NOW, { isProcessing: true })]).teams)
  expect(stateChanges(a, b)).toEqual([
    { key: 'team:backend', name: 'Backend', state: 'idle' },
    { key: 'team:design', name: 'Design', state: 'working' },
  ])
  expect(stateChanges(b, b)).toEqual([])
})

test('active branch: a working node, and a team while any of its members runs; idle/failed/review are not', () => {
  const tree = build([
    lead('b1', 'backend', 'delivered', NOW - 2 * H),
    member('b1m', 'b1', 'backend', 'dev', 'running', NOW - 1 * H, { isProcessing: true }),
    lead('d1', 'design', 'failed', NOW - 2 * H),
    lead('x1', 'ops', 'delivered', NOW - 2 * H),
  ])
  const by = (k: string) => tree.teams.find(t => t.key === k)!
  expect(isBranchActive(by('backend'))).toBe(true)
  expect(isBranchActive(by('backend').members[0]!)).toBe(true)
  expect(isBranchActive(by('design'))).toBe(false)
  expect(isBranchActive(by('ops'))).toBe(false)
})

// ── Concurrent assignments of one team ───────────────────────────────────────

const running = (id: string, slug: string, at: number, extra: Partial<SessionMeta> = {}) =>
  lead(id, slug, 'running', at, { isProcessing: true, ...extra })

test('two running leads of one team are two nodes: own task, state, session and assignment n/N', () => {
  const tree = build([
    running('b1', 'backend', NOW - 3 * H, { delegation: del('team', 'running', NOW - 3 * H, { title: 'Build the API' }) }),
    running('b2', 'backend', NOW - 1 * H, { delegation: del('team', 'running', NOW - 1 * H, { title: 'Fix the login' }) }),
  ], id => id === 'b2')
  expect(tree.teams).toHaveLength(2)
  const primary = tree.teams.find(t => t.key === 'backend')!
  const extra = tree.teams.find(t => t.key === 'backend#b2')!
  expect([primary.teamSlug, primary.name, primary.state, primary.currentTask, primary.latestSessionId, primary.assignment])
    .toEqual(['backend', 'Backend', 'working', 'Build the API', 'b1', { index: 1, total: 2 }])
  expect([extra.teamSlug, extra.name, extra.state, extra.currentTask, extra.latestSessionId, extra.assignment])
    .toEqual(['backend', 'Backend', 'needs-input', 'Fix the login', 'b2', { index: 2, total: 2 }])
  expect(primary.recent).toEqual([])
  expect(extra.recent).toEqual([])
  // counters are per node (per assignment)
  expect(tree.orchestrator).toMatchObject({ teamsWorking: 2, needsInput: 1 })
})

test('three concurrent leads: indexes run oldest → newest, the oldest keeps the plain slug', () => {
  const tree = build([running('c', 'backend', NOW - 1 * H), running('a', 'backend', NOW - 3 * H), running('b', 'backend', NOW - 2 * H)])
  const byKey = new Map(tree.teams.map(t => [t.key, t]))
  expect([...byKey.keys()].sort()).toEqual(['backend', 'backend#b', 'backend#c'])
  expect(byKey.get('backend')!.assignment).toEqual({ index: 1, total: 3 })
  expect(byKey.get('backend#b')!.assignment).toEqual({ index: 2, total: 3 })
  expect(byKey.get('backend#c')!.assignment).toEqual({ index: 3, total: 3 })
})

test('one running + one finished lead: a single node, the finished one in recent, no assignment', () => {
  const tree = build([running('b1', 'backend', NOW - 1 * H), lead('b0', 'backend', 'delivered', NOW - 5 * H)])
  expect(tree.teams).toHaveLength(1)
  const t = tree.teams[0]!
  expect([t.key, t.latestSessionId, t.assignment]).toEqual(['backend', 'b1', undefined])
  expect(t.recent.map(r => r.sessionId)).toEqual(['b0'])
})

test('the primary node\'s current task is its active lead even when a newer finished lead exists', () => {
  const tree = build([
    running('old', 'backend', NOW - 10 * H, { delegation: del('team', 'running', NOW - 10 * H, { title: 'Long migration' }) }),
    lead('done', 'backend', 'delivered', NOW - 5 * H),
    running('new', 'backend', NOW - 1 * H, { delegation: del('team', 'running', NOW - 1 * H, { title: 'Quick fix' }) }),
  ])
  const primary = tree.teams.find(t => t.key === 'backend')!
  const extra = tree.teams.find(t => t.key === 'backend#new')!
  expect([primary.currentTask, primary.latestSessionId, primary.state]).toEqual(['Long migration', 'old', 'working'])
  // the finished lead is history of the primary node; the active lead itself is not listed
  expect(primary.recent.map(r => r.sessionId)).toEqual(['done'])
  expect([extra.currentTask, extra.latestSessionId, extra.recent]).toEqual(['Quick fix', 'new', []])
})

test('members follow their lead through parentSessionId; an unmatched member stays with the primary', () => {
  const tree = build([
    running('b1', 'backend', NOW - 3 * H),
    running('b2', 'backend', NOW - 1 * H),
    lead('b0', 'backend', 'delivered', NOW - 9 * H),
    member('m1', 'b1', 'backend', 'dev', 'running', NOW - 3 * H, { isProcessing: true }),
    member('m2', 'b2', 'backend', 'dev', 'running', NOW - 1 * H, { isProcessing: true }),
    member('m0', 'b0', 'backend', 'dev', 'delivered', NOW - 9 * H),
    member('mx', 'orch', 'backend', 'lead', 'delivered', NOW - 2 * H),
  ])
  const primary = tree.teams.find(t => t.key === 'backend')!
  const extra = tree.teams.find(t => t.key === 'backend#b2')!
  const sessionsOf = (n: typeof primary) => Object.fromEntries(n.members.map(m => [m.key, [m.latestSessionId, m.recent.map(r => r.sessionId)]]))
  // dev's sessions of b1 (running) and of the finished b0 stay with the primary; b2's member moves to the extra node
  expect(sessionsOf(primary)).toEqual({ dev: ['m1', ['m0']], lead: ['mx', ['mx']] })
  expect(sessionsOf(extra)).toEqual({ dev: ['m2', []] })
  expect(extra.running).toBe(true)
})

test('direct member delegations without a lead session keep today\'s single node, also beside the unassigned bucket', () => {
  const tree = build([
    member('dm1', 'orch', 'backend', 'dev', 'running', NOW - 2 * H, { isProcessing: true }),
    member('dm2', 'orch', 'backend', 'lead', 'running', NOW - 1 * H, { isProcessing: true }),
    member('u1', 'orch', '', 'x', 'running', NOW - 1 * H, { isProcessing: true, team: undefined }),
    member('u2', 'orch', '', 'y', 'running', NOW - 1 * H, { isProcessing: true, team: undefined }),
  ])
  expect(tree.teams.map(t => [t.key, t.assignment])).toEqual(expect.arrayContaining([['backend', undefined], ['', undefined]]))
  expect(tree.teams).toHaveLength(2)
  expect(tree.teams.find(t => t.key === 'backend')!.members).toHaveLength(2)
})

test('keys stay unique across teams, members and snapshot keys; no key is a plain slug twice', () => {
  const tree = build([
    running('b1', 'backend', NOW - 3 * H), running('b2', 'backend', NOW - 1 * H),
    running('d1', 'design', NOW - 2 * H), running('d2', 'design', NOW - 1 * H),
    member('m1', 'b1', 'backend', 'dev', 'running', NOW - 3 * H, { isProcessing: true }),
    member('m2', 'b2', 'backend', 'dev', 'running', NOW - 1 * H, { isProcessing: true }),
  ])
  const teamKeys = tree.teams.map(t => t.key)
  expect(new Set(teamKeys).size).toBe(teamKeys.length)
  const snap = snapshotStates(tree.teams)
  expect(snap.size).toBe(tree.teams.length + tree.teams.reduce((n, t) => n + t.members.length, 0))
  expect(snap.has('team:backend#b2')).toBe(true)
  expect(snap.has('member:backend:dev:b2')).toBe(true)
  // team slugs can't contain the separator, so an extra node never shadows a team
  for (const t of tree.teams) expect(t.teamSlug.includes(ASSIGNMENT_KEY_SEPARATOR)).toBe(false)
})

test('live region: a second assignment announces only its own node; the oldest finishing announces nothing new', () => {
  const one = snapshotStates(build([running('b1', 'backend', NOW - 3 * H)]).teams)
  const two = snapshotStates(build([running('b1', 'backend', NOW - 3 * H), running('b2', 'backend', NOW - 1 * H)]).teams)
  expect(stateChanges(one, two)).toEqual([{ key: 'team:backend#b2', name: 'Backend', state: 'working', assignment: { index: 2, total: 2 } }])
  // b1 finishes: b2 slides into the plain slug and is still working; the extra key just disappears
  const after = snapshotStates(build([lead('b1', 'backend', 'delivered', NOW - 3 * H), running('b2', 'backend', NOW - 1 * H)]).teams)
  expect(after.get('team:backend')).toEqual({ name: 'Backend', state: 'working' })
  expect(stateChanges(two, after)).toEqual([])
})

test('when the oldest assignment finishes the node folds back: one node, the finished lead in recent', () => {
  const tree = build([lead('b1', 'backend', 'delivered', NOW - 3 * H), running('b2', 'backend', NOW - 1 * H)])
  expect(tree.teams.map(t => [t.key, t.latestSessionId, t.assignment])).toEqual([['backend', 'b2', undefined]])
  expect(tree.teams[0]!.recent.map(r => r.sessionId)).toEqual(['b1'])
})

test('extra assignment nodes are running, so the 24h rule keeps them visible', () => {
  const tree = build([running('b1', 'backend', NOW - 40 * H), running('b2', 'backend', NOW - 30 * H, { lastMessageAt: NOW - 30 * H })])
  expect(filterInactiveTeams(tree, NOW).visible.map(t => t.key).sort()).toEqual(['backend', 'backend#b2'])
})

test('a lone running lead older than a finished lead is the node\'s current work; the finished lead is in recent', () => {
  const tree = build([
    running('old', 'backend', NOW - 10 * H, { delegation: del('team', 'running', NOW - 10 * H, { title: 'Long migration' }) }),
    lead('quick', 'backend', 'delivered', NOW - 2 * H),
  ])
  expect(tree.teams).toHaveLength(1)
  const t = tree.teams[0]!
  expect([t.key, t.state, t.currentTask, t.latestSessionId, t.assignment]).toEqual(['backend', 'working', 'Long migration', 'old', undefined])
  expect(t.recent.map(r => r.sessionId)).toEqual(['quick'])
  expect(t.moreTasks).toBe(0)
  // blocked on a prompt counts as active too
  const blocked = build([running('old', 'backend', NOW - 10 * H), lead('quick', 'backend', 'delivered', NOW - 2 * H)], id => id === 'old')
  expect([blocked.teams[0]!.state, blocked.teams[0]!.latestSessionId]).toEqual(['needs-input', 'old'])
  // no active lead: today's behaviour, the newest session is the latest and nothing is current
  const idle = build([lead('a', 'backend', 'delivered', NOW - 10 * H), lead('b', 'backend', 'delivered', NOW - 2 * H)]).teams[0]!
  expect([idle.latestSessionId, idle.currentTask]).toEqual(['b', undefined])
})

test('the newer assignment finishing first leaves the older one as the node, not an extra', () => {
  const both = build([running('a', 'backend', NOW - 3 * H), running('b', 'backend', NOW - 1 * H)])
  expect(both.teams.map(t => t.key)).toEqual(['backend', 'backend#b'])
  const after = build([running('a', 'backend', NOW - 3 * H), lead('b', 'backend', 'delivered', NOW - 1 * H)])
  expect(after.teams.map(t => [t.key, t.latestSessionId, t.state, t.assignment])).toEqual([['backend', 'a', 'working', undefined]])
  expect(stateChanges(snapshotStates(both.teams), snapshotStates(after.teams))).toEqual([])
})

test('snapshot entries and changes carry the assignment of a team node, and members never do', () => {
  const tree = build([
    running('a', 'backend', NOW - 3 * H), running('b', 'backend', NOW - 1 * H),
    member('m', 'b', 'backend', 'dev', 'running', NOW - 1 * H, { isProcessing: true }),
  ])
  const snap = snapshotStates(tree.teams)
  expect(snap.get('team:backend')!.assignment).toEqual({ index: 1, total: 2 })
  expect(snap.get('member:backend:dev:b')!.assignment).toBeUndefined()
  const changes = stateChanges(new Map(), snap)
  expect(changes.find(c => c.key === 'member:backend:dev:b')).toEqual({ key: 'member:backend:dev:b', name: 'Dev', state: 'working' })
})

test('concurrent assignments of one team stay adjacent, oldest first, even when another team was active between them', () => {
  const tree = build([
    lead('b1', 'backend', 'running', NOW - 5 * H, { isProcessing: true, lastMessageAt: NOW - 5 * H }),
    lead('b2', 'backend', 'running', NOW - 4 * H, { isProcessing: true, lastMessageAt: NOW - 1 * H }),
    lead('d1', 'design', 'delivered', NOW - 3 * H, { lastMessageAt: NOW - 3 * H }),
  ])
  // Plain recency would give backend#b2, design, backend: the group ranks by its newest node instead
  expect(tree.teams.map(t => t.key)).toEqual(['backend', 'backend#b2', 'design'])
})

// ── A running lead beside a newer lead that waits on the user ────────────────

test('a newer failed lead beside a running one still needs attention (state stays working)', () => {
  const tree = build([
    running('a', 'backend', NOW - 5 * H),
    lead('b', 'backend', 'failed', NOW - 1 * H, { delegation: del('team', 'failed', NOW - 1 * H, { summary: 'build broke' }) }),
  ])
  expect(tree.teams).toHaveLength(1)
  const t = tree.teams[0]!
  expect([t.state, t.latestSessionId, t.waiting, t.attention]).toEqual(['working', 'a', 'failed', true])
  expect(tree.orchestrator).toMatchObject({ teamsWorking: 1, failed: 1, needsReview: 0 })
  expect(t.recent.map(r => [r.sessionId, r.state])).toEqual([['b', 'failed']])
  // the Map's and the strip's views of it agree
  const strip = buildStripModel(tree, NOW)
  expect(strip.attention).toBe(1)
  expect(strip.working).toBe(0)
  expect(strip.all[0]).toMatchObject({ state: 'working', attention: true, sessionId: 'a' })
})

test('a newer lead awaiting review beside a running one still needs attention', () => {
  const tree = build([running('a', 'backend', NOW - 5 * H), lead('b', 'backend', 'delivered', NOW - 1 * H, { sessionStatus: 'needs-review' })])
  const t = tree.teams[0]!
  expect([t.state, t.waiting, t.attention]).toEqual(['working', 'needs-review', true])
  expect(tree.orchestrator).toMatchObject({ failed: 0, needsReview: 1 })
  expect(buildStripModel(tree, NOW).attention).toBe(1)
})

test('only leads newer than the running one count; an older failed lead and a clean newer lead do not', () => {
  const olderFailed = build([lead('x', 'backend', 'failed', NOW - 9 * H), running('a', 'backend', NOW - 5 * H)]).teams[0]!
  expect([olderFailed.waiting, olderFailed.attention]).toEqual([undefined, false])
  const newerClean = build([running('a', 'backend', NOW - 5 * H), lead('b', 'backend', 'delivered', NOW - 1 * H)]).teams[0]!
  expect([newerClean.waiting, newerClean.attention]).toEqual([undefined, false])
  // the newest outcome decides, like the node's state would without the pin
  const newestClean = build([running('a', 'backend', NOW - 5 * H), lead('f', 'backend', 'failed', NOW - 3 * H), lead('d', 'backend', 'delivered', NOW - 1 * H)]).teams[0]!
  expect(newestClean.waiting).toBeUndefined()
})

test('with concurrent assignments the waiting lead is flagged on the primary node only', () => {
  const tree = build([
    running('a', 'backend', NOW - 5 * H), running('c', 'backend', NOW - 2 * H),
    lead('b', 'backend', 'failed', NOW - 1 * H),
  ])
  const byKey = new Map(tree.teams.map(t => [t.key, t]))
  expect(byKey.get('backend')!.waiting).toBe('failed')
  expect(byKey.get('backend#c')!.waiting).toBeUndefined()
  expect(tree.orchestrator.failed).toBe(1)
})

test('folding assignments back keeps a member\'s snapshot key: nothing is announced', () => {
  const sessions = (aDone: boolean) => [
    aDone ? lead('a', 'backend', 'delivered', NOW - 3 * H) : running('a', 'backend', NOW - 3 * H),
    running('b', 'backend', NOW - 1 * H),
    member('m', 'b', 'backend', 'dev', 'running', NOW - 1 * H, { isProcessing: true }),
  ]
  const split = build(sessions(false))
  expect(split.teams.map(t => t.key)).toEqual(['backend', 'backend#b'])
  const folded = build(sessions(true))
  expect(folded.teams.map(t => t.key)).toEqual(['backend'])
  const before = snapshotStates(split.teams), after = snapshotStates(folded.teams)
  expect([...before.keys()].filter(k => k.startsWith('member:'))).toEqual(['member:backend:dev:b'])
  expect([...after.keys()].filter(k => k.startsWith('member:'))).toEqual(['member:backend:dev:b'])
  expect(stateChanges(before, after)).toEqual([])
  // two siblings with the same member profile keep distinct keys
  const two = build([
    running('a', 'backend', NOW - 3 * H), running('b', 'backend', NOW - 1 * H),
    member('ma', 'a', 'backend', 'dev', 'running', NOW - 3 * H, { isProcessing: true }),
    member('mb', 'b', 'backend', 'dev', 'running', NOW - 1 * H, { isProcessing: true }),
  ])
  expect([...snapshotStates(two.teams).keys()].filter(k => k.startsWith('member:')).sort()).toEqual(['member:backend:dev:a', 'member:backend:dev:b'])
})

// ── Team workers (docs/design/team-workers.md §12.2, §13) ──────────────────────

const worker = (id: string, parent: string, workerId: string, status: SessionDelegation['status'], at: number, extra: Partial<SessionMeta> = {}, model = 'haiku-5-5') =>
  mk(id, {
    parentSessionId: parent,
    lastMessageAt: at,
    ...extra,
    // `extra.delegation` overrides the status text only: the worker identity always stays
    delegation: {
      ...del('worker', status, at, { worker: { teamSlug: 'backend', memberId: 'dev', workerId, connection: 'main', model, modeCeiling: 'ask', sourceCeiling: [] } }),
      ...(extra.delegation ?? {}),
      worker: { teamSlug: 'backend', memberId: 'dev', workerId, connection: 'main', model, modeCeiling: 'ask', sourceCeiling: [] },
    },
  })

/** The documented behaviour of shared `rollupCost`, so these tests don't depend on the unmerged shared module */
const rollup = (metas: readonly CostMeta[], rootId: string): CostRollup => {
  const byParent = new Map<string, CostMeta[]>()
  for (const m of metas) if (m.parentSessionId) byParent.set(m.parentSessionId, [...(byParent.get(m.parentSessionId) ?? []), m])
  const out: CostRollup = { costUsd: 0, workersCostUsd: 0, tokens: 0, sessions: 0, incomplete: false }
  const seen = new Set<string>()
  const visit = (id: string) => {
    if (seen.has(id)) return
    seen.add(id)
    const m = metas.find(x => x.id === id)
    if (m) {
      out.sessions++
      out.costUsd += m.tokenUsage?.costUsd ?? 0
      out.tokens += m.tokenUsage?.totalTokens ?? 0
      if (m.delegation?.kind === 'worker') out.workersCostUsd += m.tokenUsage?.costUsd ?? 0
      if (m.tokenUsage?.costUnknown) out.incomplete = true
    }
    for (const c of byParent.get(id) ?? []) visit(c.id)
  }
  visit(rootId)
  return out
}
const usage = (costUsd: number, extra: { costUnknown?: true; totalTokens?: number } = {}) => ({ tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 100, contextTokens: 0, costUsd, ...extra } })
const buildWith = (sessions: SessionMeta[], withRollup = true) =>
  buildMappedTree({ orchestrator: ORCH, sessions: [ORCH, ...sessions], teams: TEAMS, ...(withRollup ? { rollup } : {}) })
const devOf = (tree: ReturnType<typeof build>) => tree.teams.find(t => t.key === 'backend')?.members.find(m => m.key === 'dev') as MappedMemberNode

const baseTeam = (...extra: SessionMeta[]) => [
  lead('l', 'backend', 'running', NOW - 2 * H, { isProcessing: true }),
  member('m', 'l', 'backend', 'dev', 'running', NOW - 2 * H, { isProcessing: true }),
  ...extra,
]

describe('worker nodes', () => {
  test('a worker task hangs under the member that started it, keyed by worker id; it never becomes a team lead', () => {
    const tree = build(baseTeam(
      worker('w1', 'm', 'formatter', 'running', NOW - 1 * H, { isProcessing: true }),
      worker('w2', 'm', 'formatter', 'delivered', NOW - 5 * H),
      worker('w3', 'm', 'linker', 'delivered', NOW - 4 * H),
    ))
    const be = tree.teams[0]!
    expect(be.latestSessionId).toBe('l')
    expect(tree.teams.map(t => t.key)).toEqual(['backend'])
    const dev = devOf(tree)
    expect(dev.workers.map(w => [w.key, w.kind, w.name, w.state, w.model])).toEqual([
      ['formatter', 'worker', 'Formatter', 'working', 'haiku-5-5'],
      ['linker', 'worker', 'Linker', 'idle', 'haiku-5-5'],
    ])
    const formatter = dev.workers[0]!
    expect(formatter.latestSessionId).toBe('w1')
    expect(formatter.currentTask).toBe(`task ${NOW - 1 * H}`)
    expect(formatter.recent.map(r => r.sessionId)).toEqual(['w2'])
    expect(dev.workerSummary).toEqual({ working: 1, idle: 1, attention: 0, total: 2 })
  })

  test('worker names come from the supplied names, else the humanized id', () => {
    const tree = buildMappedTree({
      orchestrator: ORCH, sessions: [ORCH, ...baseTeam(worker('w', 'm', 'csv-cleaner', 'delivered', NOW - H))], teams: TEAMS,
      workerNames: new Map([['backend/dev/csv-cleaner', 'CSV cleaner']]),
    })
    expect(devOf(tree).workers[0]!.name).toBe('CSV cleaner')
    expect(devOf(build(baseTeam(worker('w', 'm', 'csv-cleaner', 'delivered', NOW - H)))).workers[0]!.name).toBe('Csv cleaner')
  })

  test('a running worker keeps the team running; a failed one lifts attention and the orchestrator failed count', () => {
    const quiet = build([
      lead('l', 'backend', 'delivered', NOW - 2 * H), member('m', 'l', 'backend', 'dev', 'delivered', NOW - 2 * H),
      worker('w', 'm', 'f', 'running', NOW - H, { isProcessing: true }),
    ])
    expect(quiet.teams[0]!.running).toBe(true)
    expect(isBranchActive(devOf(quiet).workers[0]!)).toBe(true)

    const failed = build([
      lead('l', 'backend', 'delivered', NOW - 2 * H), member('m', 'l', 'backend', 'dev', 'delivered', NOW - 2 * H),
      worker('w', 'm', 'f', 'failed', NOW - H, { delegation: del('worker', 'failed', NOW - H, { summary: 'bad input' }) }),
    ])
    expect(devOf(failed).workers[0]).toMatchObject({ state: 'failed', currentTask: 'bad input' })
    expect(failed.teams[0]!.attention).toBe(true)
  })

  test('a worker whose member has no session in the project is not shown (nothing to hang it under)', () => {
    const tree = build([lead('l', 'backend', 'delivered', NOW - H), worker('w', 'ghost', 'f', 'running', NOW, { isProcessing: true })])
    expect(devOf(tree)).toBeUndefined()
  })

  test('workers join the live-region snapshot, so a failure is announced', () => {
    const before = snapshotStates(build(baseTeam(worker('w', 'm', 'f', 'running', NOW - H, { isProcessing: true }))).teams)
    const after = snapshotStates(build(baseTeam(worker('w', 'm', 'f', 'failed', NOW - H, { delegation: del('worker', 'failed', NOW - H) }))).teams)
    const key = 'worker:backend:dev:l:f'
    expect(before.get(key)?.state).toBe('working')
    expect(stateChanges(before, after)).toEqual([{ key, name: 'F', state: 'failed' }])
  })

  test('summary counts split working, attention and idle', () => {
    const tree = build(baseTeam(
      worker('a', 'm', 'a', 'running', NOW, { isProcessing: true }),
      worker('b', 'm', 'b', 'failed', NOW - H, { delegation: del('worker', 'failed', NOW - H) }),
      worker('c', 'm', 'c', 'delivered', NOW - 2 * H, { sessionStatus: 'needs-review' }),
      worker('d', 'm', 'd', 'delivered', NOW - 3 * H),
      worker('e', 'm', 'e', 'stopped', NOW - 4 * H),
    ))
    expect(summarizeWorkers(devOf(tree).workers)).toEqual({ working: 1, idle: 2, attention: 2, total: 5 })
  })
})

describe('visibleWorkers (collapse rules)', () => {
  const sessionsFor = (specs: Array<[string, SessionDelegation['status'], number, Partial<SessionMeta>?]>) =>
    baseTeam(...specs.map(([id, status, at, extra]) => worker(`s-${id}`, 'm', id, status, at, extra ?? {})))
  const dev = (specs: Parameters<typeof sessionsFor>[0]) => devOf(build(sessionsFor(specs)))
  const run = { isProcessing: true }

  test('idle workers draw no nodes by default', () => {
    const m = dev([['a', 'delivered', NOW - H], ['b', 'delivered', NOW - 2 * H]])
    expect(visibleWorkers(m, { showIdle: false, now: NOW })).toEqual({ nodes: [], moreRunning: 0 })
  })

  test('running workers show; failed and needs-review stay pinned however old', () => {
    const m = dev([
      ['run', 'running', NOW - H, run],
      ['bad', 'failed', NOW - 100 * H, { delegation: del('worker', 'failed', NOW - 100 * H) }],
      ['rev', 'delivered', NOW - 90 * H, { sessionStatus: 'needs-review' }],
      ['idle', 'delivered', NOW - 2 * H],
    ])
    expect(visibleWorkers(m, { showIdle: false, now: NOW }).nodes.map(w => w.key)).toEqual(['run', 'bad', 'rev'])
  })

  test('expanding adds idle workers seen in the last 24h; older idle ones stay in the chip only (24h rule)', () => {
    const m = dev([['recent', 'delivered', NOW - 2 * H], ['old', 'delivered', NOW - 30 * H], ['stopped', 'stopped', NOW - 3 * H]])
    expect(visibleWorkers(m, { showIdle: true, now: NOW }).nodes.map(w => w.key).sort()).toEqual(['recent', 'stopped'])
    expect(m.workerSummary.idle).toBe(3)
  })

  test('more than 6 running: the first 6 by recent activity plus a "+n more", pinned failures still shown', () => {
    const specs: Array<[string, SessionDelegation['status'], number, Partial<SessionMeta>?]> = Array.from({ length: 9 }, (_, i) => [`r${i}`, 'running', NOW - (i + 1) * 10 * 60_000, run])
    specs.push(['bad', 'failed', NOW - 50 * H, { delegation: del('worker', 'failed', NOW - 50 * H) }])
    const v = visibleWorkers(dev(specs), { showIdle: false, now: NOW })
    expect(MAX_RUNNING_WORKER_NODES).toBe(6)
    expect(v.nodes.map(w => w.key)).toEqual(['r0', 'r1', 'r2', 'r3', 'r4', 'r5', 'bad'])
    expect(v.moreRunning).toBe(3)
  })

  test('exactly 6 running has no "+n more"', () => {
    const specs: Array<[string, SessionDelegation['status'], number, Partial<SessionMeta>?]> = Array.from({ length: 6 }, (_, i) => [`r${i}`, 'running', NOW - i * 60_000, run])
    expect(visibleWorkers(dev(specs), { showIdle: false, now: NOW })).toMatchObject({ moreRunning: 0 })
  })
})

describe('cost per card', () => {
  test('member = own sessions + its workers; team = lead + members + workers; no session counted twice; "of which workers"', () => {
    const tree = buildWith([
      lead('l', 'backend', 'running', NOW - 2 * H, { isProcessing: true, ...usage(0.5) }),
      member('m', 'l', 'backend', 'dev', 'running', NOW - 2 * H, { isProcessing: true, ...usage(1) }),
      worker('w1', 'm', 'f', 'delivered', NOW - H, usage(0.2)),
      worker('w2', 'm', 'f', 'delivered', NOW - 90 * 60_000, usage(0.1)),
    ])
    const dev = devOf(tree)
    expect(dev.cost!.workersCostUsd).toBeCloseTo(0.3, 6)
    expect([dev.cost!.incomplete, dev.cost!.unknown]).toEqual([false, false])
    expect(dev.cost!.costUsd).toBeCloseTo(1.3, 6)
    expect(dev.workers[0]!.cost!.costUsd).toBeCloseTo(0.3, 6)
    expect(dev.workers[0]!.cost!.workersCostUsd).toBeCloseTo(0.3, 6)
    expect(tree.teams[0]!.cost!.costUsd).toBeCloseTo(1.8, 6)
    expect(tree.teams[0]!.cost!.workersCostUsd).toBeCloseTo(0.3, 6)
    expect(costDisplay(dev.cost)).toEqual({ kind: 'known', total: '$1.30', workers: '$0.30' })
  })

  test('a team with several members adds each once; a member reused over time adds each of its sessions', () => {
    const tree = buildWith([
      lead('l', 'backend', 'delivered', NOW - 5 * H, usage(0.1)),
      member('m1', 'l', 'backend', 'dev', 'delivered', NOW - 5 * H, usage(1)),
      member('m2', 'l', 'backend', 'dev', 'delivered', NOW - 4 * H, usage(2)),
      member('m3', 'l', 'backend', 'qa', 'delivered', NOW - 3 * H, usage(4)),
    ])
    expect(devOf(tree).cost!.costUsd).toBeCloseTo(3, 6)
    expect(tree.teams[0]!.cost!.costUsd).toBeCloseTo(7.1, 6)
  })

  test('an unpriced worker task: the worker shows "n/a"; its member\'s total, priced elsewhere, becomes "at least"', () => {
    const tree = buildWith([
      lead('l', 'backend', 'running', NOW - 2 * H, { isProcessing: true }),
      member('m', 'l', 'backend', 'dev', 'running', NOW - 2 * H, { isProcessing: true, ...usage(1) }),
      worker('w', 'm', 'f', 'delivered', NOW - H, usage(0, { costUnknown: true })),
    ])
    const dev = devOf(tree)
    expect([dev.workers[0]!.cost!.incomplete, dev.workers[0]!.cost!.unknown]).toEqual([true, true])
    expect(costDisplay(dev.workers[0]!.cost)).toEqual({ kind: 'unknown' })
    expect([dev.cost!.incomplete, dev.cost!.unknown]).toEqual([true, false])
    expect(costDisplay(dev.cost)).toEqual({ kind: 'at-least', total: '$1.00' })
  })

  test('a known part plus an unknown part is "at least"; nothing priced is "n/a"; no rollup means no cost', () => {
    const mixed = buildWith(baseTeam(worker('w', 'm', 'f', 'delivered', NOW - H, usage(0.4, { costUnknown: true }))))
    expect(costDisplay(devOf(mixed).cost)).toEqual({ kind: 'at-least', total: '$0.40', workers: '$0.40' })
    expect(devOf(buildWith(baseTeam(worker('w', 'm', 'f', 'delivered', NOW - H, usage(0))), false)).cost).toBeUndefined()
    expect(costDisplay(undefined)).toBeUndefined()
  })

  test('formatting: tiny amounts never read $0.00', () => {
    expect(costDisplay({ costUsd: 0.004, workersCostUsd: 0, incomplete: false, unknown: false })).toEqual({ kind: 'known', total: '<$0.01' })
    expect(costDisplay({ costUsd: 12.345, workersCostUsd: 0, incomplete: false, unknown: false })).toEqual({ kind: 'known', total: '$12.35' })
    expect(costDisplay({ costUsd: 0, workersCostUsd: 0, incomplete: false, unknown: false })).toEqual({ kind: 'known', total: '$0.00' })
  })
})
