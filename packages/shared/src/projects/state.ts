/**
 * Project state ledger: `projects/{slug}/STATE.md`.
 *
 * The orchestrator's own working state (goals, decisions, the teams in use, open work), kept
 * outside the transcript so the chat can be compacted aggressively. Single writer (the
 * orchestrator, through `project_state_update`), replace-whole, capped. Durable lessons from many
 * writers still go to MEMORY.md (append-only). See docs/design/project-orchestration.md §7.
 *
 * Every function takes the project's **folder path** (`LoadedProject.folderPath`, derived from the
 * directory the project was found in), never a slug read from config.json: a config whose `slug`
 * names another folder must not move the file. STATE.md can be planted by anything that can write
 * the workspace, so it is read without following symlinks and with a size cap.
 */

import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readSync } from 'fs';
import { join } from 'path';
import { atomicWriteFileSync } from '../utils/files.ts';
import { debug } from '../utils/debug.ts';

export const STATE_FILENAME = 'STATE.md';

/** Max characters of STATE.md (≈ 1.5k tokens). Over the cap a write is refused, never truncated. */
export const PROJECT_STATE_MAX_CHARS = 6_000;

/** Max bytes read from STATE.md: the cap in 4-byte characters, plus slack. Larger files are refused. */
export const PROJECT_STATE_MAX_READ_BYTES = PROJECT_STATE_MAX_CHARS * 4 + 1_024;

/** Path of STATE.md inside a project folder (a sibling of config.json and MEMORY.md). */
export function getProjectStatePath(projectFolderPath: string): string {
  return join(projectFolderPath, STATE_FILENAME);
}

/** A write STATE.md refuses, with a message written for the agent that called. */
export class ProjectStateError extends Error {
  constructor(readonly code: 'empty' | 'too_large', message: string) {
    super(message);
    this.name = 'ProjectStateError';
  }
}

/** Line endings folded to \n, trailing whitespace trimmed, one final newline. */
export function normalizeProjectState(content: string): string {
  const folded = content.replace(/\r\n?/g, '\n').trim();
  return folded === '' ? '' : `${folded}\n`;
}

export interface ProjectStateRead {
  /** The ledger, or null when missing, blank or refused. */
  state: string | null;
  /** Why an existing file was not read. */
  problem?: 'symlink' | 'hardlink' | 'not_file' | 'too_large' | 'unreadable';
}

/**
 * Read STATE.md without following a symlink (lstat, then O_NOFOLLOW where the platform has it), refusing
 * a hard-linked file (`nlink > 1`), and without reading more than {@link PROJECT_STATE_MAX_READ_BYTES}. A missing file is `{ state: null }`.
 */
export function readProjectState(projectFolderPath: string): ProjectStateRead {
  const path = getProjectStatePath(projectFolderPath);
  let fd: number | undefined;
  try {
    let st;
    try {
      st = lstatSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: null };
      throw error;
    }
    if (st.isSymbolicLink()) return { state: null, problem: 'symlink' };
    if (!st.isFile()) return { state: null, problem: 'not_file' };
    if (st.size > PROJECT_STATE_MAX_READ_BYTES) return { state: null, problem: 'too_large' };
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = fstatSync(fd);
    if (!opened.isFile()) return { state: null, problem: 'not_file' };
    // A hard link to a file elsewhere (e.g. one an agent made with a shell) is not a ledger this
    // folder owns: reading it would surface that file's content as project state
    if (opened.nlink > 1) return { state: null, problem: 'hardlink' };
    if (opened.size > PROJECT_STATE_MAX_READ_BYTES) return { state: null, problem: 'too_large' };
    const buffer = Buffer.alloc(opened.size);
    let offset = 0;
    while (offset < buffer.length) {
      const n = readSync(fd, buffer, offset, buffer.length - offset, offset);
      if (n === 0) break;
      offset += n;
    }
    const content = buffer.subarray(0, offset).toString('utf-8');
    return { state: content.trim() ? content : null };
  } catch (error) {
    // O_NOFOLLOW on a symlink swapped in after lstat fails with ELOOP
    const code = (error as NodeJS.ErrnoException).code;
    debug('[readProjectState] Failed to read STATE.md:', projectFolderPath, error);
    return { state: null, problem: code === 'ELOOP' ? 'symlink' : 'unreadable' };
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* ignore */ }
  }
}

/** STATE.md, or `null` when it is missing, blank or refused (see {@link readProjectState}). */
export function loadProjectState(projectFolderPath: string): string | null {
  return readProjectState(projectFolderPath).state;
}

export interface WriteProjectStateResult {
  path: string;
  /** Characters of text stored (after normalisation, without the final newline). */
  chars: number;
  /** False when the stored content already equalled the new content: the file was left untouched. */
  changed: boolean;
}

/**
 * Replace STATE.md with `content` (atomic: temp file + rename, so a reader never sees a torn file,
 * and a symlink planted at STATE.md is replaced, not written through).
 * Refuses blank content and content over {@link PROJECT_STATE_MAX_CHARS}; nothing is written then.
 * Identical content is a no-op (`changed: false`).
 */
export function writeProjectState(
  projectFolderPath: string,
  content: string,
  maxChars = PROJECT_STATE_MAX_CHARS,
): WriteProjectStateResult {
  const normalized = normalizeProjectState(content);
  if (!normalized) {
    throw new ProjectStateError('empty', 'The state is empty. Write the current goals, decisions, teams in use and open work (replace-whole).');
  }
  // The cap counts the text, not the newline the file ends with
  const chars = normalized.length - 1;
  if (chars > maxChars) {
    throw new ProjectStateError(
      'too_large',
      `The state is ${chars} characters; the limit is ${maxChars}. Nothing was saved. Shorten it (drop finished work, keep decisions and open items; move durable lessons to project_memory_append) and call again.`,
    );
  }
  const path = getProjectStatePath(projectFolderPath);
  if (readProjectState(projectFolderPath).state === normalized) return { path, chars, changed: false };
  if (!existsSync(projectFolderPath)) mkdirSync(projectFolderPath, { recursive: true });
  atomicWriteFileSync(path, normalized);
  return { path, chars, changed: true };
}
