/**
 * Startup recovery of leftover session temp files (issue #185).
 *
 * Session writes go through a temp file that is renamed over `session.jsonl`
 * (`utils/atomic-replace.ts`). A process killed mid-write can leave the temp file behind, and
 * older builds deleted `session.jsonl` before the rename, so the temp file could be the only copy
 * of a transcript. Deleting it at startup (the old behavior) then lost the session for good.
 *
 * Per session folder, with `session.jsonl.tmp` (a full-session write) and
 * `session.jsonl.header.tmp` (a header patch) as candidates:
 *  - no candidate: nothing to do (the usual case; costs two metadata lookups)
 *  - `session.jsonl` has a valid header: it is the committed copy; the candidates are removed
 *  - `session.jsonl` is missing or invalid: the newest candidate with a valid header is moved into
 *    place (an invalid `session.jsonl` is first set aside); every other candidate is set aside
 *  - nothing is deleted when no valid `session.jsonl` exists: files that can't be used are renamed
 *    to `session.jsonl.corrupt-<timestamp>[-n]`, so they can be inspected or repaired by hand
 *  - a file that can't be read at all (I/O error, cloud-evicted) leaves the folder untouched
 *  - a folder whose `session.jsonl` is being written by this process is skipped
 */

import { existsSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { rename, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import {
  inspectSessionHeaderFile, inspectSessionHeaderFileAsync,
  type SessionHeaderState,
} from './jsonl.ts';
import { isAtomicWriteInFlight } from '../utils/atomic-replace.ts';
import { debug } from '../utils/debug.ts';

export const SESSION_FILE_NAME = 'session.jsonl';
/** Temp file of a full session write. */
export const SESSION_TMP_SUFFIX = '.tmp';
/** Temp file of a header patch (`rewriteSessionHeader`). */
export const SESSION_HEADER_TMP_SUFFIX = '.header.tmp';
/** Prefix (after `session.jsonl`) of files set aside by recovery: `session.jsonl.corrupt-<ms>`. */
export const SESSION_CORRUPT_INFIX = '.corrupt-';

const CANDIDATE_SUFFIXES = [SESSION_TMP_SUFFIX, SESSION_HEADER_TMP_SUFFIX] as const;

export type SessionRecoveryOutcome =
  | 'none'          // no temp file, or nothing safe to do
  | 'removed-tmp'   // session.jsonl is valid; leftover temp file(s) removed
  | 'recovered'     // a temp file was moved into place as session.jsonl
  | 'quarantined';  // unusable files were set aside as .corrupt-*; no session.jsonl was restored

export interface SessionRecoveryResult {
  outcome: SessionRecoveryOutcome;
  /** Files set aside, as paths of their new names. */
  quarantined: string[];
}

interface Candidate {
  name: string;
  state: SessionHeaderState;
  mtimeMs: number;
}

type Action =
  | { op: 'remove'; name: string }
  | { op: 'quarantine'; name: string }
  | { op: 'promote'; name: string };

/** Decide what to do from what was found. Pure: no file system access. */
export function planSessionRecovery(main: SessionHeaderState, candidates: Candidate[]): Action[] {
  if (candidates.length === 0) return [];
  // A file we couldn't read may be fine: touching any of the folder could lose it
  if (main === 'unreadable' || candidates.some(c => c.state === 'unreadable')) return [];

  if (main === 'valid') {
    return candidates.map(c => ({ op: 'remove', name: c.name }));
  }

  const usable = candidates
    .filter(c => c.state === 'valid')
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  const best = usable[0];
  const actions: Action[] = [];
  if (best && main === 'invalid') actions.push({ op: 'quarantine', name: SESSION_FILE_NAME });
  if (best) actions.push({ op: 'promote', name: best.name });
  for (const c of candidates) {
    if (c !== best) actions.push({ op: 'quarantine', name: c.name });
  }
  return actions;
}

function candidateNames(): string[] {
  return CANDIDATE_SUFFIXES.map(suffix => SESSION_FILE_NAME + suffix);
}

function quarantineName(stamp: number, attempt: number): string {
  return `${SESSION_FILE_NAME}${SESSION_CORRUPT_INFIX}${stamp}${attempt === 0 ? '' : `-${attempt}`}`;
}

function describe(actions: Action[]): SessionRecoveryOutcome {
  if (actions.some(a => a.op === 'promote')) return 'recovered';
  if (actions.some(a => a.op === 'quarantine')) return 'quarantined';
  if (actions.some(a => a.op === 'remove')) return 'removed-tmp';
  return 'none';
}

function logOutcome(sessionDir: string, outcome: SessionRecoveryOutcome, promoted: string | undefined, quarantined: string[]): void {
  if (outcome === 'recovered') {
    console.warn(`[sessions] Recovered ${sessionDir}: ${promoted} was the newest intact copy and is now ${SESSION_FILE_NAME}` +
      (quarantined.length ? `; set aside ${quarantined.join(', ')}` : ''));
  } else if (outcome === 'quarantined') {
    console.warn(`[sessions] ${sessionDir} has no usable ${SESSION_FILE_NAME}; kept the damaged files as ${quarantined.join(', ')}`);
  } else if (outcome === 'removed-tmp') {
    debug(`[sessions] Removed leftover temp file(s) of a crashed write in ${sessionDir}`);
  }
}

// ---------------------------------------------------------------------------------------------
// Sync
// ---------------------------------------------------------------------------------------------

function pickQuarantineTargetSync(sessionDir: string, stamp: number): string {
  for (let attempt = 0; ; attempt++) {
    const target = join(sessionDir, quarantineName(stamp, attempt));
    if (!existsSync(target)) return target;
  }
}

/**
 * Recover or clean up the temp files of one session folder. Never throws: a failure is logged and
 * leaves the folder as it was. Call before reading the folder's `session.jsonl`.
 */
export function recoverSessionFolder(sessionDir: string): SessionRecoveryResult {
  const none: SessionRecoveryResult = { outcome: 'none', quarantined: [] };
  const jsonlFile = join(sessionDir, SESSION_FILE_NAME);
  try {
    const present = candidateNames().filter(name => existsSync(join(sessionDir, name)));
    if (present.length === 0) return none;
    if (isAtomicWriteInFlight(jsonlFile)) return none;

    const main = inspectSessionHeaderFile(jsonlFile);
    const candidates: Candidate[] = present.map(name => {
      const path = join(sessionDir, name);
      let mtimeMs = 0;
      try { mtimeMs = statSync(path).mtimeMs; } catch { /* vanished: inspect says missing */ }
      return { name, state: inspectSessionHeaderFile(path), mtimeMs };
    }).filter(c => c.state !== 'missing');

    const actions = planSessionRecovery(main, candidates);
    const stamp = Date.now();
    const quarantined: string[] = [];
    let promoted: string | undefined;
    for (const action of actions) {
      const path = join(sessionDir, action.name);
      if (action.op === 'remove') {
        try { unlinkSync(path); } catch { /* already gone */ }
      } else if (action.op === 'quarantine') {
        const target = pickQuarantineTargetSync(sessionDir, stamp);
        renameSync(path, target);
        quarantined.push(target);
      } else {
        renameSync(path, jsonlFile);
        promoted = action.name;
      }
    }
    const outcome = describe(actions);
    logOutcome(sessionDir, outcome, promoted, quarantined);
    return { outcome, quarantined };
  } catch (error) {
    console.warn(`[sessions] Could not check leftover temp files in ${sessionDir}; left as they are:`, error);
    return none;
  }
}

// ---------------------------------------------------------------------------------------------
// Async
// ---------------------------------------------------------------------------------------------

async function existsAsync(path: string): Promise<boolean> {
  try { await stat(path); return true; } catch { return false; }
}

async function pickQuarantineTargetAsync(sessionDir: string, stamp: number): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    const target = join(sessionDir, quarantineName(stamp, attempt));
    if (!(await existsAsync(target))) return target;
  }
}

/** Async {@link recoverSessionFolder}, for the startup listing. */
export async function recoverSessionFolderAsync(sessionDir: string): Promise<SessionRecoveryResult> {
  const none: SessionRecoveryResult = { outcome: 'none', quarantined: [] };
  const jsonlFile = join(sessionDir, SESSION_FILE_NAME);
  try {
    // Healthy folders have no temp file: stop after these two lookups
    const found = await Promise.all(candidateNames().map(async name => {
      try { return { name, mtimeMs: (await stat(join(sessionDir, name))).mtimeMs }; } catch { return null; }
    }));
    const present = found.filter((f): f is { name: string; mtimeMs: number } => f !== null);
    if (present.length === 0) return none;
    if (isAtomicWriteInFlight(jsonlFile)) return none;

    const main = await inspectSessionHeaderFileAsync(jsonlFile);
    const candidates = (await Promise.all(present.map(async ({ name, mtimeMs }): Promise<Candidate> => ({
      name, mtimeMs, state: await inspectSessionHeaderFileAsync(join(sessionDir, name)),
    })))).filter(c => c.state !== 'missing');

    const actions = planSessionRecovery(main, candidates);
    const stamp = Date.now();
    const quarantined: string[] = [];
    let promoted: string | undefined;
    for (const action of actions) {
      const path = join(sessionDir, action.name);
      if (action.op === 'remove') {
        await unlink(path).catch(() => { /* already gone */ });
      } else if (action.op === 'quarantine') {
        const target = await pickQuarantineTargetAsync(sessionDir, stamp);
        await rename(path, target);
        quarantined.push(target);
      } else {
        await rename(path, jsonlFile);
        promoted = action.name;
      }
    }
    const outcome = describe(actions);
    logOutcome(sessionDir, outcome, promoted, quarantined);
    return { outcome, quarantined };
  } catch (error) {
    console.warn(`[sessions] Could not check leftover temp files in ${sessionDir}; left as they are:`, error);
    return none;
  }
}
