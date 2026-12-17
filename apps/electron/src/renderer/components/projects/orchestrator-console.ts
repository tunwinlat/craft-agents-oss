/**
 * Pure models behind an orchestration project's command centre (the strip of live teams and the
 * ledger line). No React, no window: unit-tested in __tests__/orchestrator-console.test.ts.
 *
 * - The strip is derived from the same `MappedTree` the Map uses, after the same 24h rule, in the
 *   same order (`compareTeamNodes`), so the two always agree. It adds a cap on the chips shown inline.
 * - The ledger line is the project's STATE.md, shown as plain text. It is untrusted data written
 *   by agents: nothing here produces markup, links or images.
 */
import { displayTier, filterInactiveTeams, type MappedNodeState, type MappedTeamNode, type MappedTree } from './mapped-tree'

/** Chips shown inline in the strip; the rest is "+N more" (opens the Map) and the expanded list. */
export const STRIP_MAX_CHIPS = 4
/**
 * The cap the server enforces on STATE.md (`PROJECT_STATE_MAX_CHARS`). Not imported: `projects/state`
 * pulls in `fs`, which has no place in the renderer bundle.
 */
export const LEDGER_MAX_CHARS = 6_000
/** Lines of STATE.md shown while the ledger line is collapsed. */
export const LEDGER_PREVIEW_LINES = 3
/** One preview line is cut here (the text is one truncated row, the full ledger is one click away). */
export const LEDGER_PREVIEW_LINE_MAX_CHARS = 160

// ── Strip ────────────────────────────────────────────────────────────────────

export interface StripChip {
  /** The node's key: `${slug}#${leadSessionId}` per assignment, the plain slug for direct member delegations */
  key: string
  name: string
  icon?: string
  state: MappedNodeState
  /** `delivered` when the assignment finished and delivered: read as "Delivered", not "Idle" */
  outcome?: 'delivered'
  /** One line: what the assignment works on, or why it failed; kept after it finished */
  task?: string
  /** The session the chip opens: the lead of this chip's assignment (the newest session of a direct-delegation chip) */
  sessionId?: string
  /** Set when the team has several visible assignments: this chip is number `index` of `total`, in start order */
  assignment?: { index: number; total: number }
  /** Nothing is running and nothing waits on the user (delivered, idle, stopped): shown muted */
  finished: boolean
  /** Waits on the user (needs input, failed, needs review) */
  attention: boolean
  /** Something of the team is running right now (a blocked or failing member can sit beside it) */
  running: boolean
}

export interface StripModel {
  /** Every assignment that passes the 24h rule, in the Map's order (attention, running, finished) */
  all: StripChip[]
  /** The first STRIP_MAX_CHIPS of `all` */
  inline: StripChip[]
  /** `all.length - inline.length` */
  overflow: number
  /**
   * Assignments waiting on the user, and the other assignments that are working. Each chip counts
   * once: a node blocked on a prompt is still "processing", but it needs you; it is not also
   * "working". (The Map's own summary counts such a node in both; this one is meant to be read as a
   * to-do.) A finished chip (delivered, idle, stopped) counts in neither.
   */
  working: number
  attention: number
  /** No team to show: the strip prints its empty line instead of chips */
  empty: boolean
}

function chipOf(team: MappedTeamNode): StripChip {
  return {
    key: team.key,
    name: team.name,
    ...(team.icon ? { icon: team.icon } : {}),
    state: team.state,
    ...(team.outcome ? { outcome: team.outcome } : {}),
    ...(team.currentTask ? { task: team.currentTask } : {}),
    ...(team.latestSessionId ? { sessionId: team.latestSessionId } : {}),
    ...(team.assignment ? { assignment: team.assignment } : {}),
    attention: team.state === 'needs-input' || team.state === 'failed' || team.state === 'needs-review' || team.attention,
    running: team.running,
    finished: displayTier(team) === 2,
  }
}

export function buildStripModel(tree: MappedTree, now: number, maxInline: number = STRIP_MAX_CHIPS): StripModel {
  // The visible nodes already come in display order, numbered `n/N` per team: no sorting of our own
  const all = filterInactiveTeams(tree, now).visible.map(chipOf)
  const inline = all.slice(0, Math.max(0, maxInline))
  return {
    all,
    inline,
    overflow: all.length - inline.length,
    working: all.filter(c => !c.attention && (c.state === 'working' || c.running)).length,
    attention: all.filter(c => c.attention).length,
    empty: all.length === 0,
  }
}

// ── Ledger ───────────────────────────────────────────────────────────────────

/** A markdown line as plain text: no heading/list/quote markers, emphasis, code ticks, link or HTML syntax. */
export function plainLine(line: string): string {
  return line
    .replace(/<[^>]*>/g, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)+/, '')
    .replace(/(\*\*|__|~~|`)/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

export interface LedgerPreview {
  /** First non-empty lines, as plain text, each cut to LEDGER_PREVIEW_LINE_MAX_CHARS */
  lines: string[]
  /** The ledger has more than the preview shows */
  hasMore: boolean
  /** The whole ledger as the user can expand it: untouched text, cut to LEDGER_MAX_CHARS */
  full: string
}

export function buildLedgerPreview(markdown: string, previewLines: number = LEDGER_PREVIEW_LINES): LedgerPreview {
  const full = markdown.length > LEDGER_MAX_CHARS ? markdown.slice(0, LEDGER_MAX_CHARS) : markdown
  const meaningful = full.split(/\r?\n/).map(plainLine).filter(Boolean)
  const lines = meaningful.slice(0, previewLines).map(l =>
    l.length > LEDGER_PREVIEW_LINE_MAX_CHARS ? `${l.slice(0, LEDGER_PREVIEW_LINE_MAX_CHARS - 1).trimEnd()}…` : l)
  const clipped = meaningful.slice(0, previewLines).some(l => l.length > LEDGER_PREVIEW_LINE_MAX_CHARS)
  return { lines, hasMore: meaningful.length > previewLines || clipped || markdown.length > full.length, full }
}

// ── STATE.md access ──────────────────────────────────────────────────────────

/**
 * What the ledger line has to show. `unavailable`: this build or server has no way to read the
 * ledger (renders nothing). `empty`: no STATE.md yet. `error`: the read failed (no retry loop; the
 * next change reads again).
 */
export type LedgerState =
  | { status: 'loading' }
  | { status: 'unavailable' }
  | { status: 'empty' }
  | { status: 'error' }
  | { status: 'ready'; markdown: string }

/**
 * The read-only STATE.md RPC (`projects:getState`, `electronAPI.getProjectState`). Optional here on
 * purpose: an older preload or server without it must leave the ledger line out, not break the space.
 */
export interface ProjectStateApi {
  getProjectState?: (workspaceId: string, projectIdOrSlug: string) => Promise<{ markdown: string | null } | null | undefined>
}

/**
 * One read of STATE.md. A missing method is `unavailable` (older server/preload: show nothing),
 * `{ markdown: null }` or blank text is `empty`, a rejection or a malformed reply is `error`.
 */
export async function readLedger(
  api: ProjectStateApi | undefined,
  workspaceId: string,
  projectIdOrSlug: string,
): Promise<LedgerState> {
  if (!api || typeof api.getProjectState !== 'function') return { status: 'unavailable' }
  try {
    const reply = await api.getProjectState(workspaceId, projectIdOrSlug)
    if (reply == null) return { status: 'empty' }
    const markdown = (reply as { markdown?: unknown }).markdown
    if (markdown == null) return { status: 'empty' }
    if (typeof markdown !== 'string') return { status: 'error' }
    return markdown.trim() ? { status: 'ready', markdown } : { status: 'empty' }
  } catch {
    return { status: 'error' }
  }
}
