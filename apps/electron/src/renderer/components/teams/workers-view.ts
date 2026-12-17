/**
 * Pure view models for the team workers settings (docs/design/team-workers.md §12.1, contract
 * `_notes/team-workers/CONTRACT.md`). No React, no window: unit-tested in
 * __tests__/workers-view.test.ts.
 *
 * The renderer can't import `teams/workers-storage` (it reads the file system), so the shipped
 * defaults and ceilings are mirrored here as placeholders for the inputs. The server clamps
 * authoritatively; a test keeps these in step with the shared module.
 */
import type { PermissionMode } from '@craft-agent/shared/agent/modes'
import type {
  MemberWorkersInfo, TeamSetupInfo, TeamWorker, TeamWorkersConfig, TeamWorkerUserUpdate, WorkerReturnKind, WorkerStats, WorkerTierCheck,
} from '@craft-agent/shared/teams/types'

export const WORKERS_DEFAULT_CONFIG: TeamWorkersConfig = {
  enabled: false,
  model: { mode: 'auto' },
  maxPermissionMode: 'guarded',
  maxPerMember: 5,
  maxConcurrentPerMember: 3,
  maxConcurrentPerTeam: 8,
}
export const WORKERS_CAP_CEILINGS = { maxPerMember: 20, maxConcurrentPerMember: 8, maxConcurrentPerTeam: 16 } as const
export const WORKER_FIELD_LIMITS = { name: 80, scope: 500, instructions: 8000 } as const

/** Days without a task after which a worker counts as unused (the prune dialog's default). */
export const PRUNE_DEFAULT_DAYS = 30
const DAY_MS = 24 * 60 * 60 * 1000

export type CapKey = keyof typeof WORKERS_CAP_CEILINGS
export const CAP_KEYS: readonly CapKey[] = ['maxPerMember', 'maxConcurrentPerMember', 'maxConcurrentPerTeam']

/** The workers config to show: the saved one, or the shipped defaults (workers off). */
export function effectiveWorkersConfig(config: TeamWorkersConfig | undefined): TeamWorkersConfig {
  return config ?? WORKERS_DEFAULT_CONFIG
}

// ── Caps ─────────────────────────────────────────────────────────────────────

export type CapProblem = { kind: 'not-integer' } | { kind: 'ceiling'; ceiling: number }

/**
 * One cap input. An empty field means "use the default" (`value: undefined`, no problem). Otherwise
 * it must be an integer ≥ 1 and at most the ceiling.
 */
export function parseCapInput(raw: string, key: CapKey): { value?: number; problem?: CapProblem } {
  const text = raw.trim()
  if (text === '') return {}
  if (!/^\d+$/.test(text)) return { problem: { kind: 'not-integer' } }
  const n = Number(text)
  if (!Number.isSafeInteger(n) || n < 1) return { problem: { kind: 'not-integer' } }
  const ceiling = WORKERS_CAP_CEILINGS[key]
  if (n > ceiling) return { problem: { kind: 'ceiling', ceiling } }
  return { value: n }
}

/** Value a cap input starts with: empty while it holds the default, so the default shows as the placeholder. */
export function capInputValue(config: TeamWorkersConfig | undefined, key: CapKey): string {
  const value = config?.[key]
  return value === undefined || value === WORKERS_DEFAULT_CONFIG[key] ? '' : String(value)
}

// ── Worker model and per-member tier status ─────────────────────────────────

export type AssignedModelStatus = 'ok' | 'connection-missing' | 'model-missing'

/** Whether the team's Assigned pair is still configured. `ok` for Auto. */
export function assignedModelStatus(config: TeamWorkersConfig | undefined, connections: TeamSetupInfo['connections']): AssignedModelStatus {
  if (!config || config.model.mode !== 'assigned') return 'ok'
  const { connection, model } = config.model
  const found = connections.find(c => c.slug === connection)
  if (!found) return 'connection-missing'
  return found.models.includes(model) ? 'ok' : 'model-missing'
}

export interface MemberTierRow {
  memberId: string
  ok: boolean
  /** `tier.message` when the member can't use workers (server wording, already plain language) */
  message?: string
  reason?: WorkerTierCheck['reason']
  /** Model workers will use for this member (ok members) */
  workerModel?: { connection: string; model: string }
}

/** One row per member for the tier status block: a warning when `tier.ok` is false, else the model workers use. */
export function memberTierRows(members: readonly Pick<MemberWorkersInfo, 'memberId' | 'tier'>[]): MemberTierRow[] {
  return members.map(({ memberId, tier }) => {
    if (!tier.ok) return { memberId, ok: false, ...(tier.message ? { message: tier.message } : {}), ...(tier.reason ? { reason: tier.reason } : {}) }
    return { memberId, ok: true, ...(tier.workerModel ? { workerModel: { connection: tier.workerModel.connection, model: tier.workerModel.model } } : {}) }
  })
}

// ── Worker rows ──────────────────────────────────────────────────────────────

export type WorkerRowData = TeamWorker & { stats?: WorkerStats; running: number }

export type WorkerChipState = 'active' | 'archived'

/**
 * State chip of a worker row. Workers have no model of their own, so there is no "model removed"
 * state: model problems show for the team (assigned model) and per member (tier check).
 */
export function workerChipState(worker: Pick<TeamWorker, 'status'>): WorkerChipState {
  return worker.status === 'archived' ? 'archived' : 'active'
}

/** "Last ran on" text source: the model of the worker's last task, if it ever ran. */
export function lastRanOn(worker: { stats?: Pick<WorkerStats, 'lastModel'> }): string | undefined {
  return worker.stats?.lastModel?.model
}

export function workerCountLabelArgs(workers: readonly Pick<TeamWorker, 'status'>[], max: number): { active: number; max: number } {
  return { active: workers.filter(w => w.status === 'active').length, max }
}

// ── Prune ────────────────────────────────────────────────────────────────────

export interface PruneCandidate {
  memberId: string
  workerId: string
  name: string
  /** never: no task ever ran; stale: last task started more than `days` ago */
  reason: 'never' | 'stale'
  lastUsedAt?: number
  costUsd: number
  costUnknownTasks: number
}

export interface PruneInput { memberId: string; worker: WorkerRowData }

/**
 * Active workers a prune would offer: never used (`useCount` 0) or not used for `days` days.
 * Archived workers and workers with a task running right now are never offered. Pure: `now` is passed in.
 */
export function selectPruneCandidates(items: readonly PruneInput[], now: number, days: number, onlyMember?: string): PruneCandidate[] {
  const cutoff = now - Math.max(0, days) * DAY_MS
  const out: PruneCandidate[] = []
  for (const { memberId, worker } of items) {
    if (onlyMember !== undefined && memberId !== onlyMember) continue
    if (worker.status !== 'active' || worker.running > 0) continue
    const useCount = worker.stats?.useCount ?? 0
    const lastUsedAt = worker.stats?.lastUsedAt
    const never = useCount === 0
    const stale = !never && (lastUsedAt === undefined || lastUsedAt < cutoff)
    if (!never && !stale) continue
    out.push({
      memberId,
      workerId: worker.id,
      name: worker.name,
      reason: never ? 'never' : 'stale',
      ...(lastUsedAt !== undefined ? { lastUsedAt } : {}),
      costUsd: worker.stats?.costUsd ?? 0,
      costUnknownTasks: worker.stats?.costUnknownTasks ?? 0,
    })
  }
  return out.sort((a, b) => a.memberId.localeCompare(b.memberId) || a.name.localeCompare(b.name))
}

/** Parses the "days" input of the prune dialog; falls back to the default for anything that isn't a whole number ≥ 0. */
export function parsePruneDays(raw: string): number {
  const text = raw.trim()
  if (!/^\d+$/.test(text)) return PRUNE_DEFAULT_DAYS
  const n = Number(text)
  return Number.isSafeInteger(n) ? Math.min(n, 3650) : PRUNE_DEFAULT_DAYS
}

export function pruneTotals(candidates: readonly PruneCandidate[], selected: ReadonlySet<string>): { count: number; costUsd: number; costUnknown: boolean } {
  let count = 0, costUsd = 0, costUnknown = false
  for (const c of candidates) {
    if (!selected.has(pruneKey(c))) continue
    count++
    costUsd += c.costUsd
    if (c.costUnknownTasks > 0) costUnknown = true
  }
  return { count, costUsd, costUnknown }
}

export const pruneKey = (c: Pick<PruneCandidate, 'memberId' | 'workerId'>): string => `${c.memberId}/${c.workerId}`

// ── Worker editor draft ──────────────────────────────────────────────────────

export interface WorkerDraft {
  name: string
  scope: string
  instructions: string
  permissionMode: PermissionMode
  returns: WorkerReturnKind
  sources: string[]
}

export function toWorkerDraft(worker: TeamWorker | undefined): WorkerDraft {
  return {
    name: worker?.name ?? '',
    scope: worker?.scope ?? '',
    instructions: worker?.instructions ?? '',
    permissionMode: worker?.permissionMode ?? 'ask',
    returns: worker?.returns ?? 'data',
    sources: worker?.sources ?? [],
  }
}

/** Only the fields the user changed since the dialog opened (like the profile editor). */
export function diffWorkerDraft(draft: WorkerDraft, original: WorkerDraft): TeamWorkerUserUpdate {
  const update: TeamWorkerUserUpdate = {}
  if (draft.name.trim() !== original.name) update.name = draft.name.trim()
  if (draft.scope.trim() !== original.scope) update.scope = draft.scope.trim()
  if (draft.instructions !== original.instructions) update.instructions = draft.instructions
  if (draft.permissionMode !== original.permissionMode) update.permissionMode = draft.permissionMode
  if (draft.returns !== original.returns) update.returns = draft.returns
  if (draft.sources.length !== original.sources.length || draft.sources.some((s, i) => s !== original.sources[i])) update.sources = draft.sources
  return update
}

export type WorkerDraftProblem = 'name-required' | 'name-too-long' | 'scope-required' | 'scope-too-long' | 'instructions-too-long'

/**
 * Control characters (C0, DEL, C1) and the Unicode line and paragraph separators: what storage refuses
 * in a worker's name and scope (shared/teams/workers-storage.ts).
 */
const CONTROL_RUN = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g

/** A pasted line break or control character becomes one space, so a single-line field can't fail at save. */
export function toSingleLine(text: string): string {
  return text.replace(CONTROL_RUN, ' ')
}

export function validateWorkerDraft(draft: WorkerDraft): WorkerDraftProblem[] {
  const problems: WorkerDraftProblem[] = []
  const name = draft.name.trim(), scope = draft.scope.trim()
  if (!name) problems.push('name-required')
  else if (name.length > WORKER_FIELD_LIMITS.name) problems.push('name-too-long')
  if (!scope) problems.push('scope-required')
  else if (scope.length > WORKER_FIELD_LIMITS.scope) problems.push('scope-too-long')
  if (draft.instructions.length > WORKER_FIELD_LIMITS.instructions) problems.push('instructions-too-long')
  return problems
}

/** Change log for display: newest first (the file stores newest last). */
export function changesNewestFirst<T extends { at: string }>(changes: readonly T[]): T[] {
  return [...changes].reverse()
}

/** Total workers a member owns (any status), for the delete-member dialog ("and its n workers"). */
export function memberWorkerCount(members: readonly Pick<MemberWorkersInfo, 'memberId' | 'workers'>[] | undefined, memberId: string): number {
  return members?.find(m => m.memberId === memberId)?.workers.filter(w => w.status === 'active').length ?? 0
}
