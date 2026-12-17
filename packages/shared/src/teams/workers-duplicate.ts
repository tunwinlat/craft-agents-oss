/**
 * Team workers — duplicate check (design §6).
 *
 * Hygiene, NOT a security boundary: `name` and `scope` are written by the member's model, so they can
 * be worded to look distinct, and `distinctFrom` reasons are not judged. Nothing that limits power
 * (modes, sources, models, caps) may depend on this check.
 *
 * Flow: lexical pre-filter (no model) → optional decision-model batch (scope text only ever passed as
 * data items, never concatenated into a question) → lexical fallback when the decision is unavailable
 * or unsure.
 */
import type { TeamWorker } from './types.ts';

export interface DuplicateCandidate {
  workerId: string;
  name: string;
  scope: string;
  similarity: number;
  /** Revision of the existing worker, for the "update it" redirect. */
  revision?: string;
}

const STOP_WORDS = new Set([
  'a', 'an', 'and', 'any', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'in', 'into', 'is', 'it', 'its',
  'of', 'on', 'or', 'that', 'the', 'their', 'then', 'this', 'to', 'use', 'using', 'with', 'worker', 'workers',
  'all', 'each', 'every', 'per', 'via', 'when', 'which', 'you', 'your', 'task', 'tasks',
]);

/** Candidates need at least this similarity to be considered at all. */
export const DUPLICATE_PREFILTER_MIN = 0.25;
/** Lexical similarity at or above which a create is refused as "overlaps" without a decision. */
export const DUPLICATE_LEXICAL_REFUSE = 0.6;
/** Decision confidence below this counts as "unsure". */
export const DUPLICATE_MIN_CONFIDENCE = 0.5;
const MAX_CANDIDATES = 3;

function tokens(text: string): string[] {
  return text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(t => t.length > 1 && !STOP_WORDS.has(t));
}

function trigrams(tokenList: string[]): Set<string> {
  const text = ` ${tokenList.join(' ')} `;
  const out = new Set<string>();
  for (let i = 0; i + 3 <= text.length; i++) out.add(text.slice(i, i + 3));
  return out;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

function dice(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return (2 * inter) / (a.size + b.size);
}

/** max(token Jaccard, trigram Dice) of two name+scope texts, in [0, 1]. */
export function lexicalSimilarity(a: { name: string; scope: string }, b: { name: string; scope: string }): number {
  const ta = tokens(`${a.name} ${a.scope}`);
  const tb = tokens(`${b.name} ${b.scope}`);
  return Math.max(jaccard(new Set(ta), new Set(tb)), dice(trigrams(ta), trigrams(tb)));
}

/** Lexical pre-filter: top 3 non-archived workers with similarity ≥ 0.25 (excluding `excludeId`). */
export function findDuplicateCandidates(
  proposed: { name: string; scope: string },
  existing: TeamWorker[],
  excludeId?: string,
): DuplicateCandidate[] {
  return existing
    .filter(w => w.status !== 'archived' && w.id !== excludeId)
    .map(w => ({ workerId: w.id, name: w.name, scope: w.scope, similarity: lexicalSimilarity(proposed, w), revision: w.revision }))
    .filter(c => c.similarity >= DUPLICATE_PREFILTER_MIN)
    .sort((x, y) => y.similarity - x.similarity || x.workerId.localeCompare(y.workerId))
    .slice(0, MAX_CANDIDATES);
}

/** Adapter over the server's decide(): one 'choice' item per candidate, options distinct|overlaps|duplicate. null = unavailable. */
export type DuplicateDecider = (
  items: Array<{ proposed: { name: string; scope: string }; existing: { id: string; scope: string } }>,
) => Promise<Array<{ choice: 'distinct' | 'overlaps' | 'duplicate'; confidence: number }> | null>;

export type DuplicateVerdict =
  | { ok: true; distinctFromNotes?: string[] }
  | { ok: false; kind: 'duplicate' | 'overlaps' | 'unsure'; candidates: DuplicateCandidate[]; message: string };

type Decision = { choice: 'distinct' | 'overlaps' | 'duplicate'; confidence: number };

const REASON_MAX = 200;

function describe(c: DuplicateCandidate): string {
  const scope = c.scope.length > 120 ? `${c.scope.slice(0, 117)}...` : c.scope;
  return `"${c.workerId}" (scope: ${scope})`;
}

function overlapsMessage(cands: DuplicateCandidate[]): string {
  const c = cands[0]!;
  return `Refused: this overlaps your worker ${describe(c)}. Widen it with update_worker${c.revision ? ` (revision ${c.revision})` : ''} instead of creating a second one.`;
}

function duplicateMessage(cands: DuplicateCandidate[]): string {
  const c = cands[0]!;
  return `Refused: this is the same task as your worker ${describe(c)}. Use it with delegate_to_worker.`;
}

function validDecisions(result: unknown, count: number): Decision[] | null {
  if (!Array.isArray(result) || result.length !== count) return null;
  const out: Decision[] = [];
  for (const r of result) {
    const choice = (r as Decision | null)?.choice;
    const confidence = Number((r as Decision | null)?.confidence);
    if (choice !== 'distinct' && choice !== 'overlaps' && choice !== 'duplicate') {
      out.push({ choice: 'distinct', confidence: 0 }); // unreadable = unsure
    } else {
      out.push({ choice, confidence: Number.isFinite(confidence) ? confidence : 0 });
    }
  }
  return out;
}

export async function checkDuplicate(input: {
  proposed: { name: string; scope: string };
  existing: TeamWorker[];
  excludeId?: string;
  distinctFrom?: Array<{ workerId: string; reason: string }>;
  decide?: DuplicateDecider;
}): Promise<DuplicateVerdict> {
  const candidates = findDuplicateCandidates(input.proposed, input.existing, input.excludeId);
  if (candidates.length === 0) return { ok: true };

  // Decision model: advice that can only turn a create into a refusal.
  let decisions: Decision[] | null = null;
  if (input.decide) {
    try {
      // Scope text goes in only as data items; the question itself is fixed inside the adapter.
      decisions = validDecisions(
        await input.decide(candidates.map(c => ({ proposed: { name: input.proposed.name, scope: input.proposed.scope }, existing: { id: c.workerId, scope: c.scope } }))),
        candidates.length,
      );
    } catch {
      decisions = null;
    }
  }

  let undecided = candidates;
  if (decisions) {
    const confident = candidates.map((c, i) => ({ c, d: decisions![i]! })).filter(x => x.d.confidence >= DUPLICATE_MIN_CONFIDENCE);
    const duplicates = confident.filter(x => x.d.choice === 'duplicate').map(x => x.c);
    if (duplicates.length > 0) {
      return { ok: false, kind: 'duplicate', candidates: duplicates, message: duplicateMessage(duplicates) };
    }
    const overlaps = confident.filter(x => x.d.choice === 'overlaps').map(x => x.c);
    if (overlaps.length > 0) {
      return { ok: false, kind: 'overlaps', candidates: overlaps, message: overlapsMessage(overlaps) };
    }
    undecided = candidates.filter((_, i) => decisions![i]!.confidence < DUPLICATE_MIN_CONFIDENCE);
    if (undecided.length === 0) return { ok: true };
  }

  // Lexical fallback for whatever the decision model didn't settle.
  const close = undecided.filter(c => c.similarity >= DUPLICATE_LEXICAL_REFUSE);
  if (close.length > 0) {
    return { ok: false, kind: 'overlaps', candidates: close, message: overlapsMessage(close) };
  }

  const reasons = new Map<string, string>();
  for (const d of input.distinctFrom ?? []) {
    const reason = typeof d?.reason === 'string' ? d.reason.trim() : '';
    if (typeof d?.workerId === 'string' && reason) reasons.set(d.workerId, reason.slice(0, REASON_MAX));
  }
  if (undecided.every(c => reasons.has(c.workerId))) {
    return { ok: true, distinctFromNotes: undecided.map(c => `Distinct from ${c.workerId}: ${reasons.get(c.workerId)}`) };
  }
  const list = undecided.map(describe).join('; ');
  return {
    ok: false,
    kind: 'unsure',
    candidates: undecided,
    message: `Unsure whether this differs from ${list}. If it truly does, call create_worker again with distinctFrom: [{workerId, reason}] naming every one of them with a one-sentence reason. Otherwise reuse (delegate_to_worker) or widen (update_worker) an existing worker.`,
  };
}

// ---- hourly attempt limiter ----

const WINDOW_MS = 60 * 60 * 1000;
export const WORKER_CHANGE_ATTEMPTS_PER_HOUR = 10;
const attempts = new Map<string, number[]>();

/** Sliding-window limiter: ≤ 10 create/update attempts per key (workspace|team|member) per hour. */
export function takeWorkerChangeAttempt(key: string, now: number = Date.now()): boolean {
  const recent = (attempts.get(key) ?? []).filter(t => now - t < WINDOW_MS);
  if (recent.length >= WORKER_CHANGE_ATTEMPTS_PER_HOUR) {
    attempts.set(key, recent);
    return false;
  }
  recent.push(now);
  attempts.set(key, recent);
  if (attempts.size > 5000) {
    for (const [k, v] of attempts) if (v.every(t => now - t >= WINDOW_MS)) attempts.delete(k);
  }
  return true;
}

/** Tests only. */
export function resetWorkerChangeAttempts(): void {
  attempts.clear();
}
