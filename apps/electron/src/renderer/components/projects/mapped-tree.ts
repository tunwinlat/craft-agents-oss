/**
 * Pure derivation of the Mapped view: orchestrator → teams → members, from session metas.
 * No React, no window: unit-tested in __tests__/mapped-tree.test.ts.
 * (docs/design/project-orchestration.md §8)
 *
 * - One node per assignment (one team lead session), keyed `${slug}#${leadSessionId}` for the
 *   node's whole life: it stays on the map with its final state (failed, awaiting review, stopped,
 *   or delivered) until the 24h rule hides it. Reusing a team creates a new node; the old one ages
 *   out on its own. A team's direct member delegations (no lead session) share one node, keyed by
 *   the plain slug. Members are keyed by profile id and sit under the lead that started them.
 * - Only non-private, non-hidden, non-archived sessions of the orchestrator's own project take part,
 *   whatever the Private unlock state (design review S9). Strings are passed through as data: the
 *   view renders them as plain text.
 * - The 24h rule is a view filter (`filterInactiveTeams`), applied per assignment node; nothing is
 *   deleted or written. The same step numbers the visible assignments of a team (`n/N`).
 * - One display order (`compareTeamNodes`) serves the strip and the Map.
 */
import { MAPPED_VIEW_TEAM_IDLE_HIDE_MS } from '@craft-agent/shared/projects/types'
import { isProjectScoped } from '@craft-agent/shared/projects/visibility'
import type { AgentTeam, SessionDelegation } from '@craft-agent/shared/teams/types'
import type { SessionMeta } from '@/atoms/sessions'
import { lastActivityOf } from '@/utils/project-space'
import { buildDelegationRows, humanizeSlug, type DelegatedSession } from '../teams/chat/team-chat-helpers'

export type MappedNodeState = 'needs-input' | 'working' | 'failed' | 'needs-review' | 'stopped' | 'idle'

/**
 * Separator in the key of an assignment node (`${teamSlug}#${leadSessionId}`). A team slug
 * matches /^[a-z0-9][a-z0-9-]*$/, so a slug can never contain it: the key can't collide with the
 * plain-slug node of a team's direct member delegations.
 */
export const ASSIGNMENT_KEY_SEPARATOR = '#'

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
  /**
   * Member profile id, or for a team node `${slug}#${leadSessionId}` (one per assignment, see
   * `ASSIGNMENT_KEY_SEPARATOR`); the plain slug only for a team's lead-less direct delegations.
   * Use `MappedTeamNode.teamSlug`, not `key`, to look the team up.
   */
  key: string
  kind: 'team' | 'member'
  name: string
  role?: string
  icon?: string
  state: MappedNodeState
  /**
   * One line (≤ 80 chars): what it works on, or why it failed. An assignment node keeps it in every
   * state (a finished one still says what the team did); a member or direct node shows it only
   * while running or failed.
   */
  currentTask?: string
  /** The untruncated text behind `currentTask` (tooltip and accessible name) */
  currentTaskFull?: string
  /** The node's newest session: what click/Enter opens */
  latestSessionId?: string
  /** Members only: the session that started the newest session (the lead, or the orchestrator). */
  ownerSessionId?: string
  /**
   * Set on an assignment node whose lead delivered its result while the node is otherwise idle: it
   * reads "Delivered" instead of "Idle". `state` stays what it really is (failed, needs-review,
   * stopped and idle are the final states; there is no "delivered" state).
   */
  outcome?: 'delivered'
  lastActiveAt: number
  /** Up to MAX_RECENT_TASKS, newest first; the running one is the "current task", not listed here */
  recent: MappedTask[]
  /** Tasks beyond `recent` */
  moreTasks: number
}

export interface MappedTeamNode extends MappedNode {
  kind: 'team'
  /** The team's slug (`''` for delegations without a team binding) */
  teamSlug: string
  /** Delegation start of the node's lead (the oldest session for a direct-delegation node): the order of the `n/N` badge */
  startedAt: number
  /**
   * `n/N` among the team's *visible* nodes, oldest start = 1; set by `filterInactiveTeams` only,
   * and only while the team has two or more visible nodes. Never set by `buildMappedTree`.
   */
  assignment?: { index: number; total: number }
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
  const listed = running ? sorted.filter(s => s !== latest) : sorted
  return {
    key, kind, name, ...extra,
    state,
    ...(current ? { currentTask: oneLine(current), currentTaskFull: current } : {}),
    ...(latest ? { latestSessionId: latest.id } : {}),
    ...(kind === 'member' && latest?.parentSessionId ? { ownerSessionId: latest.parentSessionId } : {}),
    lastActiveAt: sessions.reduce((m, s) => Math.max(m, lastActivityOf(s)), 0),
    recent: listed.slice(0, MAX_RECENT_TASKS).map(s => ({
      sessionId: s.id, title: titleOf(s.delegation), state: sessionState(s, hasPendingPrompt), at: s.delegation.startedAt,
    })),
    moreTasks: Math.max(0, listed.length - MAX_RECENT_TASKS),
  }
}

/**
 * The node of one assignment (one lead session). It keeps its one-line task whatever its state: the
 * title, or the failure summary for a failed one, so a finished node still says what the team did.
 * Its history is the team's other assignment nodes, so `recent` stays empty.
 */
function assignmentNode(
  key: string,
  name: string,
  extra: { icon?: string },
  lead: DelegatedSession,
  hasPendingPrompt?: (id: string) => boolean,
): MappedNode {
  const state = sessionState(lead, hasPendingPrompt)
  const task = state === 'failed' ? (lead.delegation.summary || titleOf(lead.delegation)) : titleOf(lead.delegation)
  return {
    key, kind: 'team', name, ...extra,
    state,
    ...(task ? { currentTask: oneLine(task), currentTaskFull: task } : {}),
    latestSessionId: lead.id,
    lastActiveAt: lastActivityOf(lead),
    recent: [],
    moreTasks: 0,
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
    const teamName = team?.name ?? (slug ? humanizeSlug(slug) : '')
    const leadIds = new Set(bucket.lead.map(l => l.id))

    // Members go under the lead that started them; the rest (started by the orchestrator, or by a
    // lead that is gone) are direct delegations and share the team's one lead-less node (plain slug)
    const membersOf = new Map<string, Map<string, DelegatedSession[]>>()
    for (const [profileId, list] of bucket.members) {
      for (const m of list) {
        const owner = m.parentSessionId && leadIds.has(m.parentSessionId) ? m.parentSessionId : ''
        let byProfile = membersOf.get(owner)
        if (!byProfile) { byProfile = new Map(); membersOf.set(owner, byProfile) }
        const sessions = byProfile.get(profileId)
        if (sessions) sessions.push(m)
        else byProfile.set(profileId, [m])
      }
    }

    const buildTeamNode = (
      base: (members: DelegatedSession[]) => MappedNode,
      lead: DelegatedSession | undefined,
      members: Map<string, DelegatedSession[]>,
    ): MappedTeamNode => {
      const memberNodes = [...members.entries()].map(([profileId, list]) => {
        const profile = team?.profiles.find(p => p.id === profileId)
        return nodeFromSessions(profileId, 'member', profile?.name ?? humanizeSlug(profileId),
          { role: profile?.role, icon: profile?.icon }, list, hasPendingPrompt)
      }).sort((a, b) => (b.lastActiveAt - a.lastActiveAt) || a.key.localeCompare(b.key))

      const memberSessions = [...members.values()].flat()
      const allSessions = lead ? [lead, ...memberSessions] : memberSessions
      const node = base(memberSessions)
      // The team works while any of its members does; a member waiting on the user lifts the team
      let state = node.state
      for (const m of memberNodes) {
        if (STATE_RANK[m.state] > STATE_RANK[state] && (m.state === 'working' || m.state === 'needs-input')) state = m.state
        else if (waitsOnUser(m.state) && STATE_RANK[state] < STATE_RANK[m.state] && state !== 'working' && state !== 'needs-input') state = m.state
      }
      const running = allSessions.some(s => s.isProcessing === true || s.delegation.status === 'running')
      return {
        ...node,
        kind: 'team',
        teamSlug: slug,
        state,
        // A delivered assignment is "Delivered", not a bare "Idle" (a failed or awaiting-review one keeps its real state)
        ...(lead?.delegation.status === 'delivered' && state === 'idle' ? { outcome: 'delivered' as const } : {}),
        startedAt: allSessions.reduce((m, s) => Math.min(m, s.delegation.startedAt), Number.POSITIVE_INFINITY),
        lastActiveAt: allSessions.reduce((m, s) => Math.max(m, lastActivityOf(s)), 0),
        members: memberNodes,
        running,
        attention: waitsOnUser(node.state) || memberNodes.some(m => waitsOnUser(m.state)),
        unassigned: slug === '',
      }
    }

    // One node per lead session, whatever its state; the key is stable for the node's whole life
    for (const lead of bucket.lead) {
      teamNodes.push(buildTeamNode(
        () => assignmentNode(`${slug}${ASSIGNMENT_KEY_SEPARATOR}${lead.id}`, teamName, { icon: team?.icon }, lead, hasPendingPrompt),
        lead,
        membersOf.get(lead.id) ?? new Map(),
      ))
    }
    const direct = membersOf.get('')
    if (direct) {
      teamNodes.push(buildTeamNode(
        sessions => nodeFromSessions(slug, 'team', teamName, { icon: team?.icon }, sessions, hasPendingPrompt),
        undefined,
        direct,
      ))
    }
  }
  teamNodes.sort(compareTeamNodes)

  const orchestratorState: MappedNodeState = hasPendingPrompt?.(orchestrator.id)
    ? 'needs-input'
    : orchestrator.isProcessing ? 'working'
    : orchestrator.sessionStatus === 'needs-review' ? 'needs-review' : 'idle'
  // Each assignment is one node and counts once. A delivered one adds nothing (idle, not running).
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

// ── Display order (shared by the strip and the Map) ─────────────────────────

/** Among nodes that wait on the user: input first, then failures, then reviews. */
const ATTENTION_RANK: Partial<Record<MappedNodeState, number>> = { 'needs-input': 0, failed: 1, 'needs-review': 2 }

/** The node's most urgent need (lowest rank), looking at its members too; `undefined` when nothing waits on the user. */
function attentionRank(t: MappedTeamNode): number | undefined {
  let best: number | undefined
  for (const st of [t.state, ...t.members.map(m => m.state)]) {
    const r = ATTENTION_RANK[st]
    if (r !== undefined && (best === undefined || r < best)) best = r
  }
  return best ?? (t.attention ? 3 : undefined)
}

/** 0 = waits on the user, 1 = running, 2 = finished (delivered, idle, stopped). */
export function displayTier(t: MappedTeamNode): 0 | 1 | 2 {
  if (attentionRank(t) !== undefined) return 0
  return t.state === 'working' || t.running ? 1 : 2
}

/**
 * The one order of the strip and the Map. Attention first (input, failed, review; oldest start
 * first), then running work (oldest start first, so chips don't trade places with every bit of
 * activity), then finished work, newest activity first. Siblings of one team are not kept together:
 * the `n/N` badge tells them apart.
 */
export function compareTeamNodes(a: MappedTeamNode, b: MappedTeamNode): number {
  const ta = displayTier(a)
  const tb = displayTier(b)
  if (ta !== tb) return ta - tb
  if (ta === 0) {
    const d = (attentionRank(a) ?? 3) - (attentionRank(b) ?? 3)
    if (d) return d
  }
  if (ta !== 2) {
    const d = a.startedAt - b.startedAt
    if (d) return d
  } else {
    const d = b.lastActiveAt - a.lastActiveAt
    if (d) return d
  }
  return a.key.localeCompare(b.key)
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
 * The 24h rule, per assignment node: a node drops out of the view when it has been idle longer than
 * `idleMs`, nothing of it is running and nothing is failed, awaiting review or blocked on the user.
 * View only. A team that is reused gets a new node; the old one ages out on its own.
 *
 * Also the one place that numbers a team's assignments: the `visible` nodes come back (same order)
 * with `assignment` set to `n/N` in start order, only for teams with two or more visible nodes.
 * `hidden` nodes get no badge.
 */
export function filterInactiveTeams(
  tree: MappedTree,
  now: number,
  idleMs: number = MAPPED_VIEW_TEAM_IDLE_HIDE_MS,
): { visible: MappedTeamNode[]; hidden: MappedTeamNode[] } {
  const shown: MappedTeamNode[] = []
  const hidden: MappedTeamNode[] = []
  for (const team of tree.teams) (isTeamInactive(team, now, idleMs) ? hidden : shown).push(team)

  const bySlug = new Map<string, MappedTeamNode[]>()
  for (const t of shown) {
    const list = bySlug.get(t.teamSlug)
    if (list) list.push(t)
    else bySlug.set(t.teamSlug, [t])
  }
  const numbered = new Map<MappedTeamNode, { index: number; total: number }>()
  for (const list of bySlug.values()) {
    if (list.length < 2) continue
    const byStart = [...list].sort((a, b) => (a.startedAt - b.startedAt) || a.key.localeCompare(b.key))
    byStart.forEach((t, i) => numbered.set(t, { index: i + 1, total: byStart.length }))
  }
  const visible = shown.map(t => (numbered.has(t) ? { ...t, assignment: numbered.get(t)! } : t))
  return { visible, hidden }
}

// ── Live-region announcements ───────────────────────────────────────────────

export interface StateSnapshotEntry {
  name: string
  state: MappedNodeState
  /** `delivered` while the node is idle after delivering: announced as "Delivered", not "Idle" */
  outcome?: 'delivered'
  /** Team nodes only, while the team has several visible assignments: which one this is (text only, never compared) */
  assignment?: { index: number; total: number }
}

/**
 * Stable key → name + state for every node, for change detection. Pass the nodes the user can see
 * (`filterInactiveTeams(...).visible`, so the badge is the one on screen). Team nodes are keyed by
 * their node key and members by node key + member id: both stay put for the node's whole life, so
 * a reorder, a renumbered badge or a node hiding changes no entry's state.
 */
export function snapshotStates(teams: readonly MappedTeamNode[]): Map<string, StateSnapshotEntry> {
  const out = new Map<string, StateSnapshotEntry>()
  for (const t of teams) {
    out.set(`team:${t.key}`, {
      name: t.name, state: t.state,
      ...(t.outcome ? { outcome: t.outcome } : {}),
      ...(t.assignment ? { assignment: t.assignment } : {}),
    })
    for (const m of t.members) out.set(`member:${t.key}:${m.key}`, { name: m.name, state: m.state })
  }
  return out
}

export interface StateChange {
  key: string
  name: string
  state: MappedNodeState
  outcome?: 'delivered'
  assignment?: { index: number; total: number }
}

/**
 * Nodes whose state (or delivered outcome) changed since `prev`. A node seen for the first time
 * counts when it is not idle, so a finished (delivered, idle) node that shows up never announces.
 * A first render (`prev` undefined) announces nothing: opening the view isn't a change.
 */
export function stateChanges(prev: ReadonlyMap<string, StateSnapshotEntry> | undefined, next: ReadonlyMap<string, StateSnapshotEntry>): StateChange[] {
  if (!prev) return []
  const out: StateChange[] = []
  for (const [key, entry] of next) {
    const before = prev.get(key)
    if (before ? (before.state !== entry.state || before.outcome !== entry.outcome) : entry.state !== 'idle') {
      out.push({
        key, name: entry.name, state: entry.state,
        ...(entry.outcome ? { outcome: entry.outcome } : {}),
        ...(entry.assignment ? { assignment: entry.assignment } : {}),
      })
    }
  }
  return out
}
