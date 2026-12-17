import { expect, test } from 'bun:test'
import { MAPPED_VIEW_TEAM_IDLE_HIDE_MS } from '@craft-agent/shared/projects/types'
import type { AgentTeam, SessionDelegation } from '@craft-agent/shared/teams/types'
import type { SessionMeta } from '@/atoms/sessions'
import { buildMappedTree, filterInactiveTeams, isBranchActive, oneLine } from '../mapped-tree'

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
