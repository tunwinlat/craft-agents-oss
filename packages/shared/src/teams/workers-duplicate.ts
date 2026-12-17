/**
 * Team workers — duplicate check (hygiene, not a security boundary; design §6). CONTRACT STUB.
 */
import type { TeamWorker } from './types.ts';

export interface DuplicateCandidate {
  workerId: string;
  name: string;
  scope: string;
  similarity: number;
}

/** Lexical pre-filter: top 3 non-archived workers with similarity ≥ 0.25 (excluding `excludeId`). */
export function findDuplicateCandidates(
  _proposed: { name: string; scope: string },
  _existing: TeamWorker[],
  _excludeId?: string,
): DuplicateCandidate[] {
  throw new Error('not implemented');
}

/** Adapter over the server's decide(): one 'choice' item per candidate, options distinct|overlaps|duplicate. null = unavailable. */
export type DuplicateDecider = (
  items: Array<{ proposed: { name: string; scope: string }; existing: { id: string; scope: string } }>,
) => Promise<Array<{ choice: 'distinct' | 'overlaps' | 'duplicate'; confidence: number }> | null>;

export type DuplicateVerdict =
  | { ok: true; distinctFromNotes?: string[] }
  | { ok: false; kind: 'duplicate' | 'overlaps' | 'unsure'; candidates: DuplicateCandidate[]; message: string };

export async function checkDuplicate(_input: {
  proposed: { name: string; scope: string };
  existing: TeamWorker[];
  excludeId?: string;
  distinctFrom?: Array<{ workerId: string; reason: string }>;
  decide?: DuplicateDecider;
}): Promise<DuplicateVerdict> {
  throw new Error('not implemented');
}

/** Sliding-window limiter: ≤ 10 create/update attempts per key (workspace|team|member) per hour. */
export function takeWorkerChangeAttempt(_key: string, _now?: number): boolean {
  throw new Error('not implemented');
}
