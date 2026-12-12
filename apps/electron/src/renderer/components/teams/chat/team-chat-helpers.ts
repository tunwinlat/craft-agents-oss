/**
 * Pure helpers for the chat-side Agent Teams UI (team picker, activity strip, role badges).
 * No React, no window: unit-tested in __tests__/team-chat-helpers.test.ts.
 */
import type { AgentTeam, SessionDelegation, SessionTeamBinding, TeamProfile } from '@craft-agent/shared/teams/types'
import type { SessionMeta } from '@/atoms/sessions'

// ── Team / profile lookup ────────────────────────────────────────────────────

export interface ResolvedTeamBinding {
  team?: AgentTeam
  profile?: TeamProfile
  /** The binding's profile is the team's lead */
  isLead: boolean
}

/** The team and profile a session acts as (either may be missing: deleted or not loaded yet). */
export function resolveTeamBinding(teams: readonly AgentTeam[], binding: SessionTeamBinding | undefined): ResolvedTeamBinding | undefined {
  if (!binding) return undefined
  const team = teams.find(t => t.slug === binding.teamSlug)
  const profile = team?.profiles.find(p => p.id === binding.profileId)
  return { team, profile, isLead: !!team && team.lead === binding.profileId }
}

/** The team's lead profile (falls back to the first profile when the lead is missing). */
export function teamLead(team: AgentTeam): TeamProfile | undefined {
  return team.profiles.find(p => p.id === team.lead) ?? team.profiles[0]
}

/** "security-lead" → "Security lead": a readable fallback when the profile isn't loaded. */
export function humanizeSlug(slug: string): string {
  const words = slug.replace(/[-_]+/g, ' ').trim()
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : slug
}

/** What a role badge shows: the profile's icon and its name (fallbacks for unloaded/deleted profiles). */
export function teamBadgeInfo(teams: readonly AgentTeam[], binding: SessionTeamBinding): { icon?: string; label: string; teamName: string; role?: string } {
  const resolved = resolveTeamBinding(teams, binding)
  return {
    icon: resolved?.profile?.icon ?? resolved?.team?.icon,
    label: resolved?.profile?.name ?? humanizeSlug(binding.profileId),
    teamName: resolved?.team?.name ?? humanizeSlug(binding.teamSlug),
    role: resolved?.profile?.role,
  }
}

/**
 * The team can only be chosen before the conversation starts: no messages yet and not running.
 */
export function canChangeTeam(meta: Pick<SessionMeta, 'messageCount' | 'isProcessing' | 'lastMessageRole' | 'lastFinalMessageId'> | undefined): boolean {
  if (!meta) return false
  return !meta.messageCount && !meta.isProcessing && !meta.lastMessageRole && !meta.lastFinalMessageId
}

/** Whether the header shows the team picker at all. */
export function shouldShowTeamPicker(teamCount: number, binding: SessionTeamBinding | undefined): boolean {
  return teamCount > 0 || !!binding
}

// ── Delegation tree ──────────────────────────────────────────────────────────

export type DelegatedSession = SessionMeta & { delegation: SessionDelegation }

export interface DelegationRow {
  session: DelegatedSession
  /** 0 for direct children of the root session */
  depth: number
}

/** Upper bound on nesting, so a corrupt parent chain can't blow up the strip. */
const MAX_DEPTH = 6

/**
 * Sessions `rootId` delegated work to, and recursively the work they delegated in turn, in display
 * order: each session followed by its own delegations, siblings by start time. Only sessions with a
 * `delegation` are included (and descended into). Loops in parent links are ignored.
 */
export function buildDelegationRows(rootId: string, sessions: Iterable<SessionMeta>): DelegationRow[] {
  const byParent = new Map<string, DelegatedSession[]>()
  for (const s of sessions) {
    if (!s.parentSessionId || !s.delegation || s.parentSessionId === s.id) continue
    const list = byParent.get(s.parentSessionId)
    if (list) list.push(s as DelegatedSession)
    else byParent.set(s.parentSessionId, [s as DelegatedSession])
  }
  const rows: DelegationRow[] = []
  const seen = new Set<string>([rootId])
  const visit = (parentId: string, depth: number) => {
    if (depth > MAX_DEPTH) return
    const children = byParent.get(parentId)
    if (!children) return
    const sorted = [...children].sort((a, b) => (a.delegation.startedAt - b.delegation.startedAt) || a.id.localeCompare(b.id))
    for (const child of sorted) {
      if (seen.has(child.id)) continue
      seen.add(child.id)
      rows.push({ session: child, depth })
      visit(child.id, depth + 1)
    }
  }
  visit(rootId, 0)
  return rows
}

/**
 * Field-wise equality of two row lists, on what the strip renders. Lets a selector skip the
 * re-render when the session map changes for unrelated reasons (streaming deltas elsewhere).
 */
export function sameDelegationRows(a: readonly DelegationRow[], b: readonly DelegationRow[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!, y = b[i]!
    if (x.depth !== y.depth) return false
    const s = x.session, t = y.session
    if (s === t) continue
    if (s.id !== t.id || !!s.isProcessing !== !!t.isProcessing || s.name !== t.name) return false
    if (s.team?.teamSlug !== t.team?.teamSlug || s.team?.profileId !== t.team?.profileId) return false
    const d = s.delegation, e = t.delegation
    if (d.status !== e.status || d.title !== e.title || d.summary !== e.summary || d.updatedAt !== e.updatedAt
      || d.startedAt !== e.startedAt || d.kind !== e.kind) return false
  }
  return true
}

// ── Status ───────────────────────────────────────────────────────────────────

/**
 * What a row shows:
 * working   — running and the session is processing (spinner)
 * waiting   — running but idle (waiting for its parent's reply, or between turns)
 * delivered / failed / stopped — as the delegation says
 */
export type DelegationDisplayStatus = 'working' | 'waiting' | 'delivered' | 'failed' | 'stopped'

export function delegationDisplayStatus(session: Pick<DelegatedSession, 'delegation' | 'isProcessing'>): DelegationDisplayStatus {
  const status = session.delegation.status
  if (status === 'running') return session.isProcessing ? 'working' : 'waiting'
  // A delivered session that was messaged again is working on the follow-up
  if (status === 'delivered' && session.isProcessing) return 'working'
  return status
}

/** Whether the row offers Stop: the session is running now. */
export function canStopDelegation(session: Pick<DelegatedSession, 'delegation' | 'isProcessing'>): boolean {
  return !!session.isProcessing
}

export interface DelegationCounts {
  running: number
  done: number
  failed: number
  stopped: number
}

export function countDelegations(rows: readonly DelegationRow[]): DelegationCounts {
  const counts: DelegationCounts = { running: 0, done: 0, failed: 0, stopped: 0 }
  for (const { session } of rows) {
    const status = delegationDisplayStatus(session)
    if (status === 'working' || status === 'waiting') counts.running++
    else if (status === 'delivered') counts.done++
    else if (status === 'failed') counts.failed++
    else counts.stopped++
  }
  return counts
}

/** The non-zero parts of a summary line, in display order ("3 running · 2 done"). */
export function summaryParts(counts: DelegationCounts): Array<{ key: keyof DelegationCounts; count: number }> {
  const order: Array<keyof DelegationCounts> = ['running', 'done', 'failed', 'stopped']
  return order.filter(key => counts[key] > 0).map(key => ({ key, count: counts[key] }))
}

/** The strip starts collapsed when it has more rows than this. */
export const STRIP_EXPANDED_MAX_ROWS = 3

// ── Time ─────────────────────────────────────────────────────────────────────

/** Compact duration: "12s", "4m 05s", "1h 07m", "2d 3h". Negative durations read as 0s. */
export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  if (total < 60) return `${total}s`
  const minutes = Math.floor(total / 60)
  if (minutes < 60) return `${minutes}m ${String(total % 60).padStart(2, '0')}s`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ${String(minutes % 60).padStart(2, '0')}m`
  const days = Math.floor(hours / 24)
  return `${days}d ${hours % 24}h`
}

/** Short age: "4m", "3h", "2d"; null under a minute (the caller says "just now"). */
export function formatAge(ms: number): string | null {
  const total = Math.max(0, Math.floor(ms / 1000))
  if (total < 60) return null
  const minutes = Math.floor(total / 60)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h`
  return `${Math.floor(hours / 24)}d`
}
