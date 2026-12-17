/**
 * Pure derivation of the Mapped view: orchestrator → teams → members → workers, from session metas.
 * No React, no window: unit-tested in __tests__/mapped-tree.test.ts.
 * (docs/design/project-orchestration.md §8)
 *
 * - Nodes are keyed by identity (team slug, member profile id), not by session, so a team reused
 *   after 30h comes back with its history.
 * - Only non-private, non-hidden, non-archived sessions of the orchestrator's own project take part,
 *   whatever the Private unlock state (design review S9). Strings are passed through as data: the
 *   view renders them as plain text.
 * - The 24h rule is a view filter (`filterInactiveTeams`); nothing is deleted or written.
 * - Workers (team workers, docs/design/team-workers.md §12.2) hang under the member whose session
 *   started them (`delegation.kind === 'worker'`), keyed by worker id. `visibleWorkers` applies the
 *   collapse rules; cost comes from an injected `rollupCost` (shared/teams/cost).
 */
import { MAPPED_VIEW_TEAM_IDLE_HIDE_MS } from '@craft-agent/shared/projects/types'
import { isProjectScoped } from '@craft-agent/shared/projects/visibility'
import type { AgentTeam, SessionDelegation } from '@craft-agent/shared/teams/types'
import type { CostMeta, CostRollup } from '@craft-agent/shared/teams/cost'
import type { SessionMeta } from '@/atoms/sessions'
import { lastActivityOf } from '@/utils/project-space'
import { buildDelegationRows, humanizeSlug, type DelegatedSession } from '../teams/chat/team-chat-helpers'

export type MappedNodeState = 'needs-input' | 'working' | 'failed' | 'needs-review' | 'stopped' | 'idle'

/**
 * Separator in the key of an extra assignment node (`${teamSlug}#${leadSessionId}`). A team slug
 * matches /^[a-z0-9][a-z0-9-]*$/, so a slug can never contain it: the key can't collide with a team.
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
   * Team slug or member profile id (identity, stable across sessions). The one exception is a team's
   * extra concurrent assignment: `${slug}#${leadSessionId}` (see `ASSIGNMENT_KEY_SEPARATOR`). Use
   * `MappedTeamNode.teamSlug`, not `key`, to look the team up.
   */
  key: string
  kind: 'team' | 'member' | 'worker'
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
  /** Members only: the session that started the newest session (the lead, or the orchestrator). Keeps the live-region key stable when assignments fold. */
  ownerSessionId?: string
  lastActiveAt: number
  /** Up to MAX_RECENT_TASKS, newest first; the running one is the "current task", not listed here */
  recent: MappedTask[]
  /** Tasks beyond `recent` */
  moreTasks: number
  /** Subtree cost (this node's sessions and everything they delegated); set when the input carries a `rollupCost` */
  cost?: MappedCost
}

export interface MappedCost {
  /** Known spend: a lower bound while `incomplete` */
  costUsd: number
  /** Of which workers' */
  workersCostUsd: number
  /** Some session in the subtree has no known price: show "n/a" / "at least", never $0 */
  incomplete: boolean
  /** No session reported a price at all (and some tokens ran): the number is not known, only "n/a" */
  unknown: boolean
}

export interface MappedWorkerNode extends MappedNode {
  kind: 'worker'
  workerId: string
  /** Model of the newest task, as resolved at its start */
  model?: string
}

/** Counts for the summary chip on a member card ("2 working · 5 idle") */
export interface WorkerSummary {
  working: number
  idle: number
  /** failed or needs review */
  attention: number
  total: number
}

export interface MappedMemberNode extends MappedNode {
  kind: 'member'
  workers: MappedWorkerNode[]
  workerSummary: WorkerSummary
}

export interface MappedTeamNode extends MappedNode {
  kind: 'team'
  /** The team's slug (`''` for delegations without a team binding). Equals `key` except for extra assignment nodes. */
  teamSlug: string
  /**
   * Set only while the team has two or more assignments (lead sessions) working at once; each one is
   * its own node. 1-based, oldest first; the oldest is the node keyed by the plain slug.
   */
  assignment?: { index: number; total: number }
  members: MappedMemberNode[]
  /** Any session of the team (lead or member) is running */
  running: boolean
  /** A failure, a review request or a blocked prompt is waiting on the user: exempt from the 24h rule */
  attention: boolean
  /**
   * Set when the node is running one lead (its `state` stays `working`) while a newer lead of the
   * team already ended failed or awaiting review. That outcome still waits on the user: it makes
   * `attention` true and counts in the orchestrator's `failed` / `needsReview`.
   */
  waiting?: 'failed' | 'needs-review'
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
  /**
   * `rollupCost` from shared/teams/cost. Injected so this module stays pure and testable; without it
   * no node carries a cost.
   */
  rollup?: (metas: readonly CostMeta[], rootSessionId: string) => CostRollup
  /** Worker display names by `${teamSlug}/${memberId}/${workerId}`; the id is humanized without one */
  workerNames?: ReadonlyMap<string, string>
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
  kind: 'team' | 'member' | 'worker',
  name: string,
  extra: { role?: string; icon?: string },
  sessions: DelegatedSession[],
  hasPendingPrompt?: (id: string) => boolean,
  /** The session that stands for the node's current work, when it isn't the newest one (see `splitActiveLeads`) */
  pin?: DelegatedSession,
): MappedNode {
  const sorted = [...sessions].sort(newestFirst)
  const latest = pin ?? sorted[0]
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

/** Members and teams that wait on the user, even though their newest session finished. */
function waitsOnUser(state: MappedNodeState): boolean {
  return state === 'failed' || state === 'needs-review' || state === 'needs-input'
}

/** A lead session that is running or blocked on a prompt: an assignment in flight. */
function isActiveLead(s: DelegatedSession, hasPendingPrompt?: (id: string) => boolean): boolean {
  const st = sessionState(s, hasPendingPrompt)
  return st === 'working' || st === 'needs-input'
}

/**
 * What the newest lead newer than `pin` waits on the user for, if anything (`failed` or
 * `needs-review`). Mirrors what the node would show without the pin: only the newest such lead counts,
 * and leads older than the pin never did.
 */
function waitingNewerThan(
  pin: DelegatedSession,
  leads: readonly DelegatedSession[],
  hasPendingPrompt?: (id: string) => boolean,
): 'failed' | 'needs-review' | undefined {
  const newer = leads.filter(s => s !== pin && newestFirst(s, pin) < 0).sort(newestFirst)
  const st = newer[0] && sessionState(newer[0], hasPendingPrompt)
  return st === 'failed' || st === 'needs-review' ? st : undefined
}

const activeLeadsOldestFirst = (leads: readonly DelegatedSession[], hasPendingPrompt?: (id: string) => boolean): DelegatedSession[] =>
  leads.filter(s => isActiveLead(s, hasPendingPrompt))
    .sort((a, b) => (a.delegation.startedAt - b.delegation.startedAt) || a.id.localeCompare(b.id))

const oldestActiveLead = (leads: readonly DelegatedSession[], hasPendingPrompt?: (id: string) => boolean): DelegatedSession | undefined =>
  activeLeadsOldestFirst(leads, hasPendingPrompt)[0]

interface ActiveLeadSplit {
  /** The oldest active lead: it stays in the node keyed by the plain slug */
  primaryLead: DelegatedSession
  /** The primary lead plus every finished or idle lead (the team's history) */
  primaryLeads: DelegatedSession[]
  /** Unattributed members, and members started by the primary lead or a finished lead */
  primaryMembers: Map<string, DelegatedSession[]>
  /** The other active leads, oldest first, each with the members it started (`parentSessionId`) */
  extras: { lead: DelegatedSession; members: Map<string, DelegatedSession[]> }[]
}

/**
 * Two or more leads of one team working at once (two `assign_team` calls) would otherwise show as
 * one node whose current task is only the newest lead. Returns `undefined` when there is at most one
 * active lead (the unchanged single-node case) or for the unbound (`''`) bucket.
 *
 * The oldest active lead keeps the plain-slug node: a new assignment then leaves the existing node's
 * key alone (only the new node is announced) and, when the oldest finishes, the next one slides into
 * the slug with the same `working` state. Members are attributed by `parentSessionId`; a member
 * whose parent isn't an extra lead (a finished lead, or none that matches) stays with the primary.
 */
function splitActiveLeads(
  slug: string,
  bucket: Bucket,
  hasPendingPrompt?: (id: string) => boolean,
): ActiveLeadSplit | undefined {
  if (slug === '') return undefined
  const active = activeLeadsOldestFirst(bucket.lead, hasPendingPrompt)
  if (active.length < 2) return undefined
  const [primaryLead, ...others] = active as [DelegatedSession, ...DelegatedSession[]]
  const extraIds = new Set(others.map(s => s.id))
  const push = (map: Map<string, DelegatedSession[]>, profileId: string, s: DelegatedSession) => {
    const list = map.get(profileId)
    if (list) list.push(s)
    else map.set(profileId, [s])
  }
  const extras = others.map(lead => ({ lead, members: new Map<string, DelegatedSession[]>() }))
  const extraByLead = new Map(extras.map(e => [e.lead.id, e]))
  const primaryMembers = new Map<string, DelegatedSession[]>()
  for (const [profileId, list] of bucket.members) {
    for (const m of list) {
      const owner = m.parentSessionId ? extraByLead.get(m.parentSessionId) : undefined
      push(owner ? owner.members : primaryMembers, profileId, m)
    }
  }
  return {
    primaryLead,
    primaryLeads: bucket.lead.filter(s => !extraIds.has(s.id)),
    primaryMembers,
    extras,
  }
}

export type CostDisplay =
  | { kind: 'known'; total: string; workers?: string }
  /** Some session had no price: the total is a lower bound */
  | { kind: 'at-least'; total: string; workers?: string }
  /** Nothing priced: "n/a", never $0 */
  | { kind: 'unknown' }

export function formatUsd(n: number): string {
  if (n > 0 && n < 0.01) return '<$0.01'
  return '$' + n.toFixed(n >= 100 ? 0 : 2)
}

/** What a card shows for its cost. Unknown price is "n/a" and an incomplete total says so; never a plain $0 for either. */
export function costDisplay(cost: MappedCost | undefined): CostDisplay | undefined {
  if (!cost) return undefined
  if (cost.unknown) return { kind: 'unknown' }
  const workers = cost.workersCostUsd > 0 ? formatUsd(cost.workersCostUsd) : undefined
  return { kind: cost.incomplete ? 'at-least' : 'known', total: formatUsd(cost.costUsd), ...(workers ? { workers } : {}) }
}

/** Counts for the member card's chip. A worker that waits on the user counts as attention, not idle. */
export function summarizeWorkers(workers: readonly MappedNode[]): WorkerSummary {
  let working = 0, idle = 0, attention = 0
  for (const w of workers) {
    if (w.state === 'working' || w.state === 'needs-input') working++
    else if (w.state === 'failed' || w.state === 'needs-review') attention++
    else idle++
  }
  return { working, idle, attention, total: workers.length }
}

/** More running workers than this under one member render as the first N plus a "+n more" node. */
export const MAX_RUNNING_WORKER_NODES = 6

export interface VisibleWorkers {
  /** Worker nodes to draw, in display order */
  nodes: MappedWorkerNode[]
  /** Running workers beyond `MAX_RUNNING_WORKER_NODES`, behind one "+n more" node */
  moreRunning: number
}

/**
 * Collapse rules for a member's workers (design §12.2):
 * - running workers (working or blocked on a prompt) draw nodes, first 6 by recent activity;
 * - failed and needs-review workers stay pinned, whatever their age;
 * - idle and stopped workers draw nodes only with `showIdle` (the member's expand chevron), and then
 *   only while active in the last 24h (the 24h rule), so a long-quiet worker stays in the chip only.
 */
export function visibleWorkers(
  member: Pick<MappedMemberNode, 'workers'>,
  opts: { showIdle: boolean; now: number; idleMs?: number },
): VisibleWorkers {
  const idleMs = opts.idleMs ?? MAPPED_VIEW_TEAM_IDLE_HIDE_MS
  const rank = (w: MappedNode) => STATE_RANK[w.state]
  const sorted = [...member.workers].sort((a, b) => (rank(b) - rank(a)) || (b.lastActiveAt - a.lastActiveAt) || a.key.localeCompare(b.key))
  const running = sorted.filter(w => w.state === 'working' || w.state === 'needs-input')
  const pinned = sorted.filter(w => w.state === 'failed' || w.state === 'needs-review')
  const idle = opts.showIdle ? sorted.filter(w => (w.state === 'idle' || w.state === 'stopped') && opts.now - w.lastActiveAt <= idleMs) : []
  return {
    nodes: [...running.slice(0, MAX_RUNNING_WORKER_NODES), ...pinned, ...idle],
    moreRunning: Math.max(0, running.length - MAX_RUNNING_WORKER_NODES),
  }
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
  // Worker task sessions by the session that started them (a member's session)
  const workersByParent = new Map<string, DelegatedSession[]>()
  const delegated: DelegatedSession[] = []
  for (const { session } of buildDelegationRows(orchestrator.id, pool)) {
    delegated.push(session)
    if (session.delegation.kind === 'worker') {
      const parent = session.parentSessionId ?? ''
      const list = workersByParent.get(parent)
      if (list) list.push(session)
      else workersByParent.set(parent, [session])
      continue
    }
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

  const costMetas = delegated as unknown as readonly CostMeta[]
  /** Sum of the rollups of the sessions of `set` whose parent isn't in `set` (no session counted twice) */
  const costOf = (set: readonly DelegatedSession[]): MappedCost | undefined => {
    if (!input.rollup) return undefined
    const ids = new Set(set.map(s => s.id))
    let costUsd = 0, workersCostUsd = 0, incomplete = false, tokens = 0
    for (const s of set) {
      if (s.parentSessionId && ids.has(s.parentSessionId)) continue
      const r = input.rollup(costMetas, s.id)
      costUsd += r.costUsd
      workersCostUsd += r.workersCostUsd
      tokens += r.tokens
      if (r.incomplete) incomplete = true
    }
    return { costUsd, workersCostUsd, incomplete, unknown: incomplete && costUsd === 0 && tokens > 0 }
  }
  const workerSessionsOf = (sessions: readonly DelegatedSession[]): DelegatedSession[] =>
    sessions.flatMap(s => workersByParent.get(s.id) ?? [])

  const buildWorkers = (slug: string, profileId: string, workerSessions: DelegatedSession[]): MappedWorkerNode[] => {
    const byWorker = new Map<string, DelegatedSession[]>()
    for (const s of workerSessions) {
      const id = s.delegation.worker?.workerId ?? s.id
      const list = byWorker.get(id)
      if (list) list.push(s)
      else byWorker.set(id, [s])
    }
    return [...byWorker.entries()].map(([workerId, list]) => {
      const node = nodeFromSessions(workerId, 'worker', input.workerNames?.get(`${slug}/${profileId}/${workerId}`) ?? humanizeSlug(workerId), {}, list, hasPendingPrompt)
      const newest = [...list].sort(newestFirst)[0]
      const cost = costOf(list)
      return {
        ...node,
        kind: 'worker' as const,
        workerId,
        ...(newest?.delegation.worker?.model ? { model: newest.delegation.worker.model } : {}),
        ...(cost ? { cost } : {}),
      }
    }).sort((a, b) => (b.lastActiveAt - a.lastActiveAt) || a.key.localeCompare(b.key))
  }

  const teamNodes: MappedTeamNode[] = []
  const memberSessionsOf = (members: ReadonlyMap<string, DelegatedSession[]>) => [...members.values()].flat()
  for (const [slug, bucket] of buckets) {
    const team = teams.find(t => t.slug === slug)
    const teamName = team?.name ?? (slug ? humanizeSlug(slug) : '')
    const buildTeamNode = (
      key: string,
      leads: DelegatedSession[],
      members: Map<string, DelegatedSession[]>,
      pin: DelegatedSession | undefined,
      assignment: MappedTeamNode['assignment'],
    ): MappedTeamNode => {
      const memberNodes: MappedMemberNode[] = [...members.entries()].map(([profileId, list]) => {
        const profile = team?.profiles.find(p => p.id === profileId)
        const base = nodeFromSessions(profileId, 'member', profile?.name ?? humanizeSlug(profileId),
          { role: profile?.role, icon: profile?.icon }, list, hasPendingPrompt)
        const workerSessions = workerSessionsOf(list)
        const workers = buildWorkers(slug, profileId, workerSessions)
        const cost = costOf([...list, ...workerSessions])
        return {
          ...base,
          kind: 'member' as const,
          ...(cost ? { cost } : {}),
          workers,
          workerSummary: summarizeWorkers(workers),
        }
      }).sort((a, b) => (b.lastActiveAt - a.lastActiveAt) || a.key.localeCompare(b.key))

      const allSessions = [...leads, ...memberSessionsOf(members)]
      const teamCost = costOf([...allSessions, ...workerSessionsOf(allSessions)])
      // A direct member delegation has no lead session: the team's own task history is then empty and
      // its newest session is the newest member session
      const own = leads.length > 0 ? leads : allSessions
      const base = nodeFromSessions(key, 'team', teamName, { icon: team?.icon }, own, hasPendingPrompt, pin)
      // The team works while any of its members does; a member waiting on the user lifts the team
      let state = base.state
      for (const m of memberNodes) {
        if (STATE_RANK[m.state] > STATE_RANK[state] && (m.state === 'working' || m.state === 'needs-input')) state = m.state
        else if (waitsOnUser(m.state) && STATE_RANK[state] < STATE_RANK[m.state] && state !== 'working' && state !== 'needs-input') state = m.state
      }
      const running = [...allSessions, ...workerSessionsOf(allSessions)].some(s => s.isProcessing === true || s.delegation.status === 'running')
      // A pinned lead hides newer leads from `latest`; one of them that waits on the user must not vanish
      const waiting = pin ? waitingNewerThan(pin, leads, hasPendingPrompt) : undefined
      return {
        ...base,
        kind: 'team',
        teamSlug: slug,
        ...(assignment ? { assignment } : {}),
        ...(waiting ? { waiting } : {}),
        ...(teamCost ? { cost: teamCost } : {}),
        state,
        lastActiveAt: allSessions.reduce((m, s) => Math.max(m, lastActivityOf(s)), 0),
        members: memberNodes,
        running,
        attention: waitsOnUser(base.state) || !!waiting || memberNodes.some(m => waitsOnUser(m.state) || m.workers.some(w => waitsOnUser(w.state))),
        unassigned: slug === '',
      }
    }

    const split = splitActiveLeads(slug, bucket, hasPendingPrompt)
    if (!split) {
      // A lone active lead is the node's current work even when a newer lead already finished
      const active = slug === '' ? undefined : oldestActiveLead(bucket.lead, hasPendingPrompt)
      teamNodes.push(buildTeamNode(slug, bucket.lead, bucket.members, active, undefined))
      continue
    }
    // Each assignment is a node of its own, so the strip and the Map count one per assignment
    // (the orchestrator counters below then count per node too)
    const total = split.extras.length + 1
    teamNodes.push(buildTeamNode(slug, split.primaryLeads, split.primaryMembers, split.primaryLead, { index: 1, total }))
    split.extras.forEach((extra, i) => {
      teamNodes.push(buildTeamNode(`${slug}${ASSIGNMENT_KEY_SEPARATOR}${extra.lead.id}`, [extra.lead], extra.members, extra.lead, { index: i + 2, total }))
    })
  }
  // Most recently active first. Concurrent assignments of one team stay together, oldest first, so
  // activity in one of them doesn't make the siblings trade places: the group ranks by its newest node.
  const groupActivity = new Map<string, number>()
  for (const t of teamNodes) groupActivity.set(t.teamSlug, Math.max(groupActivity.get(t.teamSlug) ?? 0, t.lastActiveAt))
  teamNodes.sort((a, b) => {
    if (a.teamSlug === b.teamSlug) return ((a.assignment?.index ?? 0) - (b.assignment?.index ?? 0)) || (b.lastActiveAt - a.lastActiveAt) || a.key.localeCompare(b.key)
    return (groupActivity.get(b.teamSlug)! - groupActivity.get(a.teamSlug)!) || a.key.localeCompare(b.key)
  })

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
      needsReview: teamNodes.filter(t => t.state === 'needs-review' || t.waiting === 'needs-review').length,
      failed: teamNodes.filter(t => t.state === 'failed' || t.waiting === 'failed' || t.members.some(m => m.state === 'failed')).length,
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

export interface StateSnapshotEntry {
  name: string
  state: MappedNodeState
  /** Team nodes only, while the team has concurrent assignments: which one this is */
  assignment?: { index: number; total: number }
}

/** Stable key → name + state for every node of the tree (teams by node key, members by team slug + member + owner session, workers likewise plus worker id), for change detection. */
export function snapshotStates(teams: readonly MappedTeamNode[]): Map<string, StateSnapshotEntry> {
  const out = new Map<string, StateSnapshotEntry>()
  for (const t of teams) {
    out.set(`team:${t.key}`, { name: t.name, state: t.state, ...(t.assignment ? { assignment: t.assignment } : {}) })
    // Keyed by team slug + member + the session that started it, not by the node: when concurrent
    // assignments fold back into one node the member keeps its key (no spurious announcement), and
    // siblings' members stay apart because each belongs to one lead.
    for (const m of t.members) {
      out.set(`member:${t.teamSlug}:${m.key}:${m.ownerSessionId ?? ''}`, { name: m.name, state: m.state })
      for (const w of m.workers) out.set(`worker:${t.teamSlug}:${m.key}:${m.ownerSessionId ?? ''}:${w.key}`, { name: w.name, state: w.state })
    }
  }
  return out
}

export interface StateChange { key: string; name: string; state: MappedNodeState; assignment?: { index: number; total: number } }

/**
 * Nodes whose state changed since `prev` (new nodes count when they are not idle). A first render
 * (`prev` undefined) announces nothing: opening the view isn't a change.
 */
export function stateChanges(prev: ReadonlyMap<string, StateSnapshotEntry> | undefined, next: ReadonlyMap<string, StateSnapshotEntry>): StateChange[] {
  if (!prev) return []
  const out: StateChange[] = []
  for (const [key, entry] of next) {
    const before = prev.get(key)
    if (before ? before.state !== entry.state : entry.state !== 'idle') out.push({ key, name: entry.name, state: entry.state, ...(entry.assignment ? { assignment: entry.assignment } : {}) })
  }
  return out
}
