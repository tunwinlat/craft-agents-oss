import { constants, lstatSync, readlinkSync, realpathSync, type BigIntStats } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { dirname } from 'node:path';
import { currentProtectedReadPaths } from './current-protected-paths.ts';
import { isProtectedReadPath } from './protected-paths.ts';

export const PROTECTED_READ_DENIED = 'Access denied: cannot read sensitive files';
const CHANGED_FILE = 'Access denied: file path changed before it could be opened';

function sameIdentity(a: BigIntStats, b: BigIntStats): boolean {
  return a.ino !== 0n && a.dev === b.dev && a.ino === b.ino;
}

function entry(path: string): BigIntStats {
  return lstatSync(path, { bigint: true });
}

// Platforms without /proc/self/fd expose only the opened file's identity to Node. Verify the
// canonical directory chain too: replacing an entry changes its parent directory's metadata.
function parentEntries(path: string): Array<{ path: string; info: BigIntStats }> {
  const parents: Array<{ path: string; info: BigIntStats }> = [];
  for (let parent = dirname(path); ; parent = dirname(parent)) {
    const info = entry(parent);
    if (!info.isDirectory()) throw new Error(CHANGED_FILE);
    parents.push({ path: parent, info });
    if (dirname(parent) === parent) return parents;
  }
}

export interface VerifiedReadFile {
  path: string;
  handle: FileHandle;
  stats: BigIntStats;
}

/**
 * Authorize the requested and canonical paths, then read exclusively from the opened file.
 * The callback borrows the handle until it returns. Stable symlinks to allowed files work
 * because we open the checked canonical target. A swapped leaf or ancestor fails closed.
 */
export async function withVerifiedReadFile<T>(
  requestedPath: string,
  consume: (file: VerifiedReadFile) => T | Promise<T>,
  options: { checkPath?: (path: string) => void; authorize?: (path: string) => Promise<void> } = {},
): Promise<T> {
  const protectedPaths = currentProtectedReadPaths();
  const check = (path: string) => {
    if (isProtectedReadPath(path, protectedPaths)) throw new Error(PROTECTED_READ_DENIED);
    options.checkPath?.(path);
  };
  // Refuse device namespaces and protected spellings before opening anything.
  if (isProtectedReadPath(requestedPath, protectedPaths)) throw new Error(PROTECTED_READ_DENIED);
  const path = realpathSync.native(requestedPath);
  check(path);
  const before = entry(path);
  if (!before.isFile()) throw new Error('Access denied: expected a regular file');
  if (before.nlink !== 1n) throw new Error(PROTECTED_READ_DENIED);
  const parents = process.platform === 'linux' ? [] : parentEntries(path);
  await options.authorize?.(path);

  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ELOOP') throw new Error(CHANGED_FILE);
      throw error;
    });
  try {
    const stats = await handle.stat({ bigint: true });
    if (!stats.isFile() || stats.nlink !== 1n) throw new Error(PROTECTED_READ_DENIED);
    if (!sameIdentity(before, stats) || before.ctimeNs !== stats.ctimeNs) throw new Error(CHANGED_FILE);
    if (process.platform === 'linux') {
      // readlink reports the opened dentry, including a rename or deletion since open.
      if (readlinkSync(`/proc/self/fd/${handle.fd}`) !== path) throw new Error(CHANGED_FILE);
    } else {
      if (realpathSync.native(path) !== path) throw new Error(CHANGED_FILE);
      for (const parent of parents) {
        const after = entry(parent.path);
        if (!after.isDirectory() || !sameIdentity(parent.info, after) || parent.info.ctimeNs !== after.ctimeNs
          || parent.info.mtimeNs !== after.mtimeNs) throw new Error(CHANGED_FILE);
      }
    }
    // Refresh the secret roots after opening. Configuration and messaging state can appear while
    // a read awaits authorization or I/O. A path lookup here never supplies the bytes.
    const liveProtectedPaths = currentProtectedReadPaths();
    if (isProtectedReadPath(path, liveProtectedPaths) || isProtectedReadPath(requestedPath, liveProtectedPaths)) {
      throw new Error(PROTECTED_READ_DENIED);
    }
    return await consume({ path, handle, stats });
  } finally {
    await handle.close();
  }
}
