/**
 * Crash-safe file replacement.
 *
 * Every helper here follows one rule: the target is never deleted before its replacement is in
 * place. `rename()` replaces an existing file in one step on every platform Node and Bun run on
 * (POSIX `rename(2)`; Windows `MoveFileEx` with `MOVEFILE_REPLACE_EXISTING`), so a process killed
 * at any point leaves either the old file or the new one, never neither.
 *
 * Windows can refuse the rename with EPERM / EBUSY / EACCES while another handle (an antivirus
 * scanner, a file watcher, a reader) holds the target open. That is transient, so the rename is
 * retried a few times with a short, bounded delay. The target is not deleted to get around it: a
 * delete followed by a failed or interrupted rename loses the file (issue #185).
 *
 * Durability: the temp file is fsynced before the rename, so a power loss cannot leave a renamed
 * but empty file; the directory is fsynced after it where the platform allows, so the rename
 * itself survives.
 */

import { closeSync, fsyncSync, openSync, renameSync, writeSync } from 'node:fs';
import { open, rename } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';

/** Errors with which Windows refuses to rename over a file another handle holds open, or a read-only one. */
export const RETRYABLE_REPLACE_CODES: ReadonlySet<string> = new Set(['EPERM', 'EACCES', 'EBUSY']);

/** Waits between rename attempts (ms), so at most 5 retries and about 0.4 s in all. */
export const DEFAULT_REPLACE_RETRY_DELAYS_MS: readonly number[] = [10, 25, 50, 100, 200];

/** Directory fsync errors that only mean the platform can't do it (Windows, some network file systems). */
const DIR_FSYNC_IGNORED_CODES = new Set(['EISDIR', 'EPERM', 'EINVAL', 'EACCES', 'ENOTSUP', 'EBADF', 'ENOSYS']);

export interface AtomicReplaceOptions {
  /** Treated as this platform when deciding whether to retry; default `process.platform`. */
  platform?: NodeJS.Platform;
  /** Waits between rename attempts; default {@link DEFAULT_REPLACE_RETRY_DELAYS_MS}. */
  retryDelaysMs?: readonly number[];
  /** Skip the directory fsync after the rename. Default false. */
  skipDirectorySync?: boolean;
}

/** The fs calls the helpers make, replaceable by tests (a crash is simulated by a rename that throws). */
export interface AtomicReplaceOps {
  rename: (from: string, to: string) => Promise<void>;
  renameSync: (from: string, to: string) => void;
}

const defaultOps: AtomicReplaceOps = { rename, renameSync };
let ops: AtomicReplaceOps = defaultOps;

/** Tests only: replace the rename calls. Returns a function that restores the real ones. */
export function setAtomicReplaceOpsForTests(overrides: Partial<AtomicReplaceOps>): () => void {
  const previous = ops;
  ops = { ...previous, ...overrides };
  return () => { ops = previous; };
}

// ---------------------------------------------------------------------------------------------
// In-flight registry
// ---------------------------------------------------------------------------------------------

const inFlight = new Map<string, number>();

/**
 * Whether this process is writing `target` through these helpers right now. Startup recovery of
 * leftover temp files (`sessions/recovery.ts`) must not touch the temp of a write still going on
 * in this process: the session listing also runs while the app is up.
 */
export function isAtomicWriteInFlight(target: string): boolean {
  return (inFlight.get(target) ?? 0) > 0;
}

/** Mark `target` as being written until the returned function is called (call it once, in `finally`). */
export function beginAtomicWrite(target: string): () => void {
  inFlight.set(target, (inFlight.get(target) ?? 0) + 1);
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    const left = (inFlight.get(target) ?? 1) - 1;
    if (left <= 0) inFlight.delete(target);
    else inFlight.set(target, left);
  };
}

// ---------------------------------------------------------------------------------------------
// Replace
// ---------------------------------------------------------------------------------------------

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function shouldRetry(error: unknown, attempt: number, options: AtomicReplaceOptions): number | null {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') return null;
  const code = errorCode(error);
  if (!code || !RETRYABLE_REPLACE_CODES.has(code)) return null;
  const delays = options.retryDelaysMs ?? DEFAULT_REPLACE_RETRY_DELAYS_MS;
  return attempt < delays.length ? delays[attempt]! : null;
}

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Move a finished temp file over `target` in one step. Never deletes `target`. On Windows a
 * refused rename (EPERM / EBUSY / EACCES) is retried a few times; any other failure, or the last
 * refusal, is thrown with `target` untouched. Fsyncs the directory afterwards where supported.
 */
export async function replaceFile(tmpFile: string, target: string, options: AtomicReplaceOptions = {}): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await ops.rename(tmpFile, target);
      break;
    } catch (error) {
      const delay = shouldRetry(error, attempt, options);
      if (delay === null) throw error;
      await new Promise<void>(resolve => setTimeout(resolve, delay));
    }
  }
  if (!options.skipDirectorySync) await syncDirectory(dirname(target));
}

/** Synchronous {@link replaceFile}; the retry waits block the thread (at most about 0.4 s). */
export function replaceFileSync(tmpFile: string, target: string, options: AtomicReplaceOptions = {}): void {
  for (let attempt = 0; ; attempt++) {
    try {
      ops.renameSync(tmpFile, target);
      break;
    } catch (error) {
      const delay = shouldRetry(error, attempt, options);
      if (delay === null) throw error;
      sleepSync(delay);
    }
  }
  if (!options.skipDirectorySync) syncDirectorySync(dirname(target));
}

// ---------------------------------------------------------------------------------------------
// fsync
// ---------------------------------------------------------------------------------------------

/** fsync a finished file, so a power loss can't leave it empty after a rename. */
export async function syncFile(path: string): Promise<void> {
  const handle = await open(path, 'r+');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function syncDirectory(dir: string): Promise<void> {
  if (process.platform === 'win32') return; // Windows can't open a directory for fsync
  let handle;
  try {
    handle = await open(dir, 'r');
    await handle.sync();
  } catch (error) {
    const code = errorCode(error);
    if (!code || !DIR_FSYNC_IGNORED_CODES.has(code)) throw error;
  } finally {
    await handle?.close().catch(() => { /* already closed */ });
  }
}

function syncDirectorySync(dir: string): void {
  if (process.platform === 'win32') return;
  let fd: number | undefined;
  try {
    fd = openSync(dir, 'r');
    fsyncSync(fd);
  } catch (error) {
    const code = errorCode(error);
    if (!code || !DIR_FSYNC_IGNORED_CODES.has(code)) throw error;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Write + replace
// ---------------------------------------------------------------------------------------------

export interface AtomicWriteOptions extends AtomicReplaceOptions {
  /** The temp file to write; default `<target>.tmp`. Pass a unique name when writers can overlap. */
  tmpFile?: string;
  /** File mode for a newly created temp file (for example 0o600). */
  mode?: number;
}

/** A unique temp name beside `target`, for writers that can overlap. */
export function uniqueTmpPath(target: string): string {
  return `${target}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
}

/**
 * Write `data` to a temp file beside `target`, fsync it, then replace `target` with it. A crash
 * at any point leaves `target` with its previous contents; at worst a stale temp file remains.
 * The temp file is left in place when the replace fails (it holds the newest data); the next
 * write overwrites it.
 */
export async function atomicWriteFile(
  target: string,
  data: string | Uint8Array,
  options: AtomicWriteOptions = {},
): Promise<void> {
  const tmpFile = options.tmpFile ?? `${target}.tmp`;
  const end = beginAtomicWrite(target);
  try {
    const handle = await open(tmpFile, 'w', options.mode);
    try {
      await handle.writeFile(data, typeof data === 'string' ? 'utf-8' : undefined);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await replaceFile(tmpFile, target, options);
  } finally {
    end();
  }
}

/** Synchronous {@link atomicWriteFile}. */
export function atomicWriteFileSyncDurable(
  target: string,
  data: string | Uint8Array,
  options: AtomicWriteOptions = {},
): void {
  const tmpFile = options.tmpFile ?? `${target}.tmp`;
  const end = beginAtomicWrite(target);
  try {
    const fd = openSync(tmpFile, 'w', options.mode);
    try {
      const bytes = typeof data === 'string' ? Buffer.from(data, 'utf-8') : data;
      let written = 0;
      while (written < bytes.length) written += writeSync(fd, bytes, written);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    replaceFileSync(tmpFile, target, options);
  } finally {
    end();
  }
}
