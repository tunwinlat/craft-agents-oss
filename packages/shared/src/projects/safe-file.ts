/**
 * Reading and appending project files that other sessions (or anything that can write the
 * workspace) can influence, without following a planted symlink and without reading an unbounded
 * file (security review S7/S14). Same pattern as `readProjectState` for STATE.md.
 */

import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, writeSync } from 'node:fs';
import { debug } from '../utils/debug.ts';

/** Largest part of a file `readTextNoFollow` reads; a bigger file is read as its head and its tail. */
export const MEMORY_MAX_READ_BYTES = 256 * 1024;

export interface SafeTextRead {
  /** The text, or null when the file is missing, not a regular file, a symlink or unreadable. */
  text: string | null;
  /** True when the file was bigger than `maxBytes` and only its start and end were read. */
  truncated?: boolean;
  problem?: 'symlink' | 'hardlink' | 'not_file' | 'unreadable';
}

function readExactly(fd: number, length: number, position: number): Buffer {
  const buffer = Buffer.alloc(length);
  let offset = 0;
  while (offset < length) {
    const n = readSync(fd, buffer, offset, length - offset, position + offset);
    if (n === 0) break;
    offset += n;
  }
  return buffer.subarray(0, offset);
}

/**
 * Read a text file without following a symlink (lstat, then O_NOFOLLOW where the platform has it),
 * refusing a hard-linked file (`nlink > 1`), and without reading more than `maxBytes`. A larger file yields its first 30% and last 70% of `maxBytes`
 * (notes are appended at the end), joined by a marker line, so a long-lived file keeps working.
 */
export function readTextNoFollow(path: string, maxBytes = MEMORY_MAX_READ_BYTES): SafeTextRead {
  let fd: number | undefined;
  try {
    let st;
    try {
      st = lstatSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { text: null };
      throw error;
    }
    if (st.isSymbolicLink()) return { text: null, problem: 'symlink' };
    if (!st.isFile()) return { text: null, problem: 'not_file' };
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = fstatSync(fd);
    if (!opened.isFile()) return { text: null, problem: 'not_file' };
    // A hard link to a file elsewhere is not a file this folder owns (nlink > 1)
    if (opened.nlink > 1) return { text: null, problem: 'hardlink' };
    if (opened.size <= maxBytes) return { text: readExactly(fd, opened.size, 0).toString('utf-8') };
    const head = Math.floor(maxBytes * 0.3);
    const tail = maxBytes - head;
    const start = readExactly(fd, head, 0).toString('utf-8');
    const end = readExactly(fd, tail, opened.size - tail).toString('utf-8');
    return { text: `${start}\n\n…[${opened.size - maxBytes} bytes of this file were not read]…\n\n${end}`, truncated: true };
  } catch (error) {
    // O_NOFOLLOW on a symlink swapped in after lstat fails with ELOOP
    const code = (error as NodeJS.ErrnoException).code;
    debug('[readTextNoFollow] Failed to read:', path, error);
    return { text: null, problem: code === 'ELOOP' ? 'symlink' : 'unreadable' };
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* ignore */ }
  }
}

export class UnsafeFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeFileError';
  }
}

/**
 * Append `buildChunk(lastBytes)` to a file with one `O_APPEND` write, creating it. Refuses a symlink, a hard-linked file
 * or a non-regular file (a planted link would redirect the write elsewhere). `lastBytes` are the file's
 * final (up to) 2 bytes, for choosing a separator without reading the whole file.
 */
export function appendTextNoFollow(path: string, buildChunk: (lastBytes: string) => string): number {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink()) throw new UnsafeFileError(`${path} is a symbolic link: refusing to write through it.`);
    if (!st.isFile()) throw new UnsafeFileError(`${path} is not a regular file.`);
  } catch (error) {
    if (error instanceof UnsafeFileError) throw error;
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0), 0o644);
    const opened = fstatSync(fd);
    if (!opened.isFile()) throw new UnsafeFileError(`${path} is not a regular file.`);
    // A hard link to a file elsewhere is not a file this folder owns (same rule as readTextNoFollow)
    if (opened.nlink > 1) throw new UnsafeFileError(`${path} is a hard link (nlink > 1): refusing to write through it.`);
    const last = opened.size > 0 ? readExactly(fd, Math.min(2, opened.size), opened.size - Math.min(2, opened.size)).toString('utf-8') : '';
    const chunk = buildChunk(last);
    writeSync(fd, chunk);
    return Buffer.byteLength(chunk, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') throw new UnsafeFileError(`${path} is a symbolic link: refusing to write through it.`);
    throw error;
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch { /* ignore */ }
  }
}
