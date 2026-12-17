/**
 * Pure derivation of the Mapped view: orchestrator → teams → members, from session metas.
 * No React, no window: unit-tested in __tests__/mapped-tree.test.ts.
 * (docs/design/project-orchestration.md §8)
 *
 * - Nodes are keyed by identity (team slug, member profile id), not by session, so a team reused
 *   after 30h comes back with its history.
 * - Only non-private, non-hidden, non-archived sessions of the orchestrator's own project take part,
 *   whatever the Private unlock state (design review S9). Strings are passed through as data: the
 *   view renders them as plain text.
 * - The 24h rule is a view filter (`filterInactiveTeams`); nothing is deleted or written.
 */
import { MAPPED_VIEW_TEAM_IDLE_HIDE_MS } from '@craft-agent/shared/projects/types'
import { isProjectScoped } from '@craft-agent/shared/projects/visibility'
import type { AgentTeam, SessionDelegation } from '@craft-agent/shared/teams/types'
import type { SessionMeta } from '@/atoms/sessions'
import { lastActivityOf } from '@/utils/project-space'
import { buildDelegationRows, humanizeSlug, type DelegatedSession } from '../teams/chat/team-chat-helpers'

export type MappedNodeState = 'needs-input' | 'working' | 'failed' | 'needs-review' | 'stopped' | 'idle'

/** Longest current-task one-liner kept in the model; the full text stays in `currentTaskFull`. */
export const CURRENT_TASK_MAX_CHARS = 80
export const MAX_RECENT_TASKS = 3

export interface MappedTask {
  sessionId: string
  title: string
  state: MappedNodeState
  /** Delegation start, for the relative time next to the row */
  at: number
}

export interface MappedNode {
  /** Team slug or member profile id (identity, stable across sessions) */
  key: string
  kind: 'team' | 'member'
  name: string
  role?: string
  icon?: string
  state: MappedNodeState
  /** One line (≤ 80 chars): what it is working on now, or why it failed. Absent when idle. */
  currentTask?: string
  /** The untruncated text behind `currentTask` (tooltip and accessible name) */
  currentTaskFull?: string
  /** The node's newest session: what click/Enter opens */
  latestSessionId?: string
  lastActiveAt: number
  /** Up to MAX_RECENT_TASKS, newest first; the running one is the "current task", not listed here */
  recent: MappedTask[]
  /** Tasks beyond `recent` */
  moreTasks: number
}

export interface MappedTeamNode extends MappedNode {
  kind: 'team'
  members: MappedNode[]
  /** Any session of the team (lead or member) is running */
  running: boolean
  /** A failure, a review request or a blocked prompt is waiting on the user: exempt from the 24h rule */
  attention: boolean
  /** True when the node stands for delegations without a team binding */
  unassigned: boolean
}

export interface MappedOrchestratorNode {
  sessionId: string
  name: string
  state: MappedNodeState
  teamsWorking: number
  needsReview: number
  failed: number
  needsInput: number
}

export interface MappedTree {
  orchestrator: MappedOrchestratorNode
  teams: MappedTeamNode[]
}

export interface BuildMappedTreeInput {
  orchestrator: SessionMeta
  sessions: Iterable<SessionMeta>
  teams: readonly AgentTeam[]
  /** Sessions blocked on a permission prompt (a hidden member session is otherwise invisible) */
  hasPendingPrompt?: (sessionId: string) => boolean
}

/** Collapses whitespace/newlines and cuts to `max` chars with an ellipsis. */
export function oneLine(text: string, max = CURRENT_TASK_MAX_CHARS): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat.length <= max) return flat
  return `${flat.slice(0, Math.max(0, max - 1)).trimEnd()}…`
}

const titleOf = (d: SessionDelegation): string => oneLine(d.title || d.task || '', 120)

function sessionState(s: DelegatedSession, hasPendingPrompt?: (id: string) => boolean): MappedNodeState {
  if (hasPendingPrompt?.(s.id)) return 'needs-input'
  if (s.delegation.status === 'failed') return 'failed'
  if (s.isProcessing || s.delegation.status === 'running') return 'working'
  if (s.delegation.status === 'stopped') return 'stopped'
  if (s.sessionStatus === 'needs-review') return 'needs-review'
  return 'idle'
}

/** Higher = shown first when a node stands for several sessions. */
const STATE_RANK: Record<MappedNodeState, number> = {
  'needs-input': 5, working: 4, failed: 3, 'needs-review': 2, stopped: 1, idle: 0,
}

const newestFirst = (a: DelegatedSession, b: DelegatedSession) =>
  (b.delegation.startedAt - a.delegation.startedAt) || b.id.localeCompare(a.id)

interface Bucket {
  /** Sessions started by `assign_team` / `handover_to_team` for this team */
  lead: DelegatedSession[]
  /** Member sessions by profile id */
  members: Map<string, DelegatedSession[]>
}

function nodeFromSessions(
  key: string,
  kind: 'team' | 'member',
  name: string,
  extra: { role?: string; icon?: string },
  sessions: DelegatedSession[],
  hasPendingPrompt?: (id: string) => boolean,
): MappedNode {
  const sorted = [...sessions].sort(newestFirst)
  const latest = sorted[0]
  const latestState = latest ? sessionState(latest, hasPendingPrompt) : 'idle'
  // A needs-review or blocked older session is still waiting on the user: it lifts the node's state
  let state = latestState
  for (const s of sorted) {
    const st = sessionState(s, hasPendingPrompt)
    if ((st === 'needs-input' || st === 'needs-review') && STATE_RANK[st] > STATE_RANK[state]) state = st
  }
  const running = latestState === 'working' || latestState === 'needs-input'
  const current = latest && (running || latestState === 'failed')
    ? (latestState === 'failed' ? (latest.delegation.summary || titleOf(latest.delegation)) : titleOf(latest.delegation))
    : ''
  const listed = running ? sorted.slice(1) : sorted
  return {
    key, kind, name, ...extra,
    state,
    ...(current ? { currentTask: oneLine(current), currentTaskFull: current } : {}),
    ...(latest ? { latestSessionId: latest.id } : {}),
    lastActiveAt: sessions.reduce((m, s) => Math.max(m, lastActivityOf(s)), 0),
    recent: listed.slice(0, MAX_RECENT_TASKS).map(s => ({
      sessionId: s.id, title: titleOf(s.delegation), state: sessionState(s, hasPendingPrompt), at: s.delegation.startedAt,
    })),
    moreTasks: Math.max(0, listed.length - MAX_RECENT_TASKS),
  }
}

/** Members and teams that wait on the user, even though their newest session finished. */
function waitsOnUser(state: MappedNodeState): boolean {
  return state === 'failed' || state === 'needs-review' || state === 'needs-input'
}

export function buildMappedTree(input: BuildMappedTreeInput): MappedTree {
  const { orchestrator, teams, hasPendingPrompt } = input
  // Private sessions never take part, even when Private is unlocked (S9); same for hidden/archived
  const pool: SessionMeta[] = []
  for (const s of input.sessions) {
    if (s.hidden || s.isArchived || !isProjectScoped(s)) continue
    if (s.projectId !== orchestrator.projectId) continue
    pool.push(s)
  }

  const buckets = new Map<string, Bucket>()
  const bucketOf = (slug: string): Bucket => {
    let b = buckets.get(slug)
    if (!b) { b = { lead: [], members: new Map() }; buckets.set(slug, b) }
    return b
  }
  for (const { session } of buildDelegationRows(orchestrator.id, pool)) {
    const slug = session.team?.teamSlug ?? ''
    const bucket = bucketOf(slug)
    if (session.delegation.kind === 'member') {
      const id = session.team?.profileId ?? session.id
      const list = bucket.members.get(id)
      if (list) list.push(session)
      else bucket.members.set(id, [session])
    } else {
      bucket.lead.push(session)
    }
  }

  const teamNodes: MappedTeamNode[] = []
  for (const [slug, bucket] of buckets) {
    const team = teams.find(t => t.slug === slug)
    const memberNodes = [...bucket.members.entries()].map(([profileId, list]) => {
      const profile = team?.profiles.find(p => p.id === profileId)
      return nodeFromSessions(profileId, 'member', profile?.name ?? humanizeSlug(profileId),
        { role: profile?.role, icon: profile?.icon }, list, hasPendingPrompt)
    }).sort((a, b) => (b.lastActiveAt - a.lastActiveAt) || a.key.localeCompare(b.key))

    const allSessions = [...bucket.lead, ...[...bucket.members.values()].flat()]
    // A direct member delegation has no lead session: the team's own task history is then empty and
    // its newest session is the newest member session
    const own = bucket.lead.length > 0 ? bucket.lead : allSessions
    const base = nodeFromSessions(slug, 'team', team?.name ?? (slug ? humanizeSlug(slug) : ''),
      { icon: team?.icon }, own, hasPendingPrompt)
    // The team works while any of its members does; a member waiting on the user lifts the team
    let state = base.state
    for (const m of memberNodes) {
      if (STATE_RANK[m.state] > STATE_RANK[state] && (m.state === 'working' || m.state === 'needs-input')) state = m.state
      else if (waitsOnUser(m.state) && STATE_RANK[state] < STATE_RANK[m.state] && state !== 'working' && state !== 'needs-input') state = m.state
    }
    const running = allSessions.some(s => s.isProcessing === true || s.delegation.status === 'running')
    teamNodes.push({
      ...base,
      kind: 'team',
      state,
      lastActiveAt: allSessions.reduce((m, s) => Math.max(m, lastActivityOf(s)), 0),
      members: memberNodes,
      running,
      attention: waitsOnUser(base.state) || memberNodes.some(m => waitsOnUser(m.state)),
      unassigned: slug === '',
    })
  }
  teamNodes.sort((a, b) => (b.lastActiveAt - a.lastActiveAt) || a.key.localeCompare(b.key))

  const orchestratorState: MappedNodeState = hasPendingPrompt?.(orchestrator.id)
    ? 'needs-input'
    : orchestrator.isProcessing ? 'working'
    : orchestrator.sessionStatus === 'needs-review' ? 'needs-review' : 'idle'
  return {
    orchestrator: {
      sessionId: orchestrator.id,
      name: orchestrator.name || '',
      state: orchestratorState,
      teamsWorking: teamNodes.filter(t => t.state === 'working' || t.running).length,
      needsReview: teamNodes.filter(t => t.state === 'needs-review').length,
      failed: teamNodes.filter(t => t.state === 'failed' || t.members.some(m => m.state === 'failed')).length,
      needsInput: teamNodes.filter(t => t.state === 'needs-input' || t.members.some(m => m.state === 'needs-input')).length,
    },
    teams: teamNodes,
  }
}

/**
 * A branch is "active" while work flows through it: the node is running, or (for a team) any of
 * its members is. The Mapped view highlights and animates the connector leading into such a node.
 */
export function isBranchActive(node: MappedNode | MappedTeamNode): boolean {
  return node.state === 'working' || ('running' in node && node.running)
}

export function isTeamInactive(team: MappedTeamNode, now: number, idleMs: number = MAPPED_VIEW_TEAM_IDLE_HIDE_MS): boolean {
  return now - team.lastActiveAt > idleMs && !team.running && !team.attention
}

/**
 * The 24h rule: a team drops out of the view when it has been idle longer than `idleMs`, nothing
 * of it is running and nothing is failed, awaiting review or blocked on the user. View only: a team
 * that is reused (a new session bumps `lastActiveAt`) reappears on the next evaluation.
 */
export function filterInactiveTeams(
  tree: MappedTree,
  now: number,
  idleMs: number = MAPPED_VIEW_TEAM_IDLE_HIDE_MS,
): { visible: MappedTeamNode[]; hidden: MappedTeamNode[] } {
  const visible: MappedTeamNode[] = []
  const hidden: MappedTeamNode[] = []
  for (const team of tree.teams) (isTeamInactive(team, now, idleMs) ? hidden : visible).push(team)
  return { visible, hidden }
}

// ── Live-region announcements ───────────────────────────────────────────────

export interface StateSnapshotEntry { name: string; state: MappedNodeState }

/** node key → name + state for every node of the tree (teams and members), for change detection. */
export function snapshotStates(teams: readonly MappedTeamNode[]): Map<string, StateSnapshotEntry> {
  const out = new Map<string, StateSnapshotEntry>()
  for (const t of teams) {
    out.set(`team:${t.key}`, { name: t.name, state: t.state })
    for (const m of t.members) out.set(`member:${t.key}:${m.key}`, { name: m.name, state: m.state })
  }
  return out
}

export interface StateChange { key: string; name: string; state: MappedNodeState }

/**
 * Nodes whose state changed since `prev` (new nodes count when they are not idle). A first render
 * (`prev` undefined) announces nothing: opening the view isn't a change.
 */
export function stateChanges(prev: ReadonlyMap<string, StateSnapshotEntry> | undefined, next: ReadonlyMap<string, StateSnapshotEntry>): StateChange[] {
  if (!prev) return []
  const out: StateChange[] = []
  for (const [key, entry] of next) {
    const before = prev.get(key)
    if (before ? before.state !== entry.state : entry.state !== 'idle') out.push({ key, name: entry.name, state: entry.state })
  }
  return out
}
