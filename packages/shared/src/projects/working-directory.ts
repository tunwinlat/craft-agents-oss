/**
 * Validation of a project's working directory (security review S1).
 *
 * A project's working directory is write authority: Guarded mode runs file writes inside a
 * session's directory without asking, Native Codex sandboxes write there, and every future session of
 * the project inherits it. So an agent that can bind a directory grants itself persistent, prompt-free
 * access to it. This helper decides what an agent may bind:
 *
 * 1. Input is one string without NUL; `~` and `~/` expand, `~user` does not; the result is absolute;
 *    UNC, device and drive-relative paths are refused.
 * 2. The path is canonicalised on disk first (symlinks and `..` resolved the way the kernel does,
 *    the part that does not exist yet appended) and the canonical path is what is checked and stored.
 * 3. Agent mode only: strictly inside the home directory or the workspace default working directory,
 *    and no dot-segment below that base (`~/.ssh`, `~/.config`, `~/proj/.git/hooks`, ...).
 * 4. Never equal to, inside, or an ancestor of: the app config dir, any workspace root, or a protected path.
 * 5. An existing path must be a directory.
 * 6. `mkdir` only on request, with the result re-validated afterwards (a race on a symlinked
 *    intermediate component); what this call created is removed again if the re-check fails.
 *
 * Pure of app state: everything it needs about the install comes in through the context.
 */

import { lstatSync, mkdirSync, rmdirSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { resolvePhysical } from '../agent/core/physical-path.ts';

export class WorkingDirectoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkingDirectoryError';
  }
}

export interface WorkingDirectoryContext {
  /** The user's home directory. */
  home: string;
  /** The workspace's default working directory, when one is configured. */
  workspaceDefaultWorkingDir?: string;
  /** The app config directory. */
  configDir: string;
  /** Every workspace root (as a whole, not only sessions/ and tasks/). */
  workspaceRoots: readonly string[];
  /** Protected read paths (credentials, Codex profile, ...). */
  protectedPaths: readonly string[];
  /**
   * 'agent' (default): the allowlist applies. 'user': a person chose the folder in the UI, so only the
   * type and denylist rules apply (config dir and workspace roots, not protected paths in general).
   */
  mode?: 'agent' | 'user';
  /** Test seam: creates the directory chain. Defaults to `mkdirSync(path, { recursive: true })`. */
  mkdir?: (path: string) => void;
}

export interface ValidatedWorkingDirectory {
  /** Canonical absolute path: store this. */
  path: string;
  /** Whether it exists now (as a directory). */
  exists: boolean;
}

const MAX_PATH_LENGTH = 4096;
/** How many missing levels `createWorkingDirectory` will create. */
export const MAX_CREATED_LEVELS = 6;
const CASE_INSENSITIVE = process.platform === 'win32' || process.platform === 'darwin';

const fold = (p: string): string => (CASE_INSENSITIVE ? p.toLowerCase() : p);

function canonical(path: string): string {
  return resolvePhysical(path).path;
}

/** `target` is `base` or inside it. Both canonical. */
function isWithin(base: string, target: string): boolean {
  const rel = relative(fold(base), fold(target));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** `rel` of target below base (both canonical, target inside base), split into segments. */
function segmentsBelow(base: string, target: string): string[] {
  const rel = relative(base, target);
  return rel === '' ? [] : rel.split(sep).filter(Boolean);
}

/** Expand `~` and `~/`, reject everything that is not a plain absolute path. */
export function expandWorkingDirectoryInput(raw: unknown, home: string): string {
  if (typeof raw !== 'string') throw new WorkingDirectoryError('workingDirectory must be a string.');
  const value = raw.trim();
  if (!value) throw new WorkingDirectoryError('workingDirectory is empty.');
  if (value.includes('\0')) throw new WorkingDirectoryError('workingDirectory contains a NUL character.');
  if (value.length > MAX_PATH_LENGTH) throw new WorkingDirectoryError('workingDirectory is too long.');
  // UNC (\\host\share, //host/share), device (\\?\, \\.\) and other special prefixes
  if (/^[\\/]{2}/.test(value)) throw new WorkingDirectoryError('UNC and device paths are not allowed as a working directory.');
  // Drive-relative: C:foo (a drive letter followed by anything but a separator)
  if (/^[a-zA-Z]:(?![\\/])/.test(value)) throw new WorkingDirectoryError('Drive-relative paths are not allowed: use a full path.');
  if (process.platform === 'win32' && /^[a-zA-Z]:[\\/].*:/.test(value)) throw new WorkingDirectoryError('Alternate data streams are not allowed in a working directory.');

  let expanded = value;
  if (value === '~') expanded = home;
  else if (value.startsWith('~/') || value.startsWith('~\\')) expanded = `${home}${sep}${value.slice(2)}`;
  else if (value.startsWith('~')) throw new WorkingDirectoryError('"~user" paths are not supported: use ~/ for your own home directory or a full path.');

  if (!isAbsolute(expanded)) throw new WorkingDirectoryError('workingDirectory must be an absolute path (or start with ~/).');
  return resolve(expanded); // lexical clean-up only; symlinks are resolved next
}

type Kind = 'dir' | 'missing' | 'other';

function kindOf(path: string): Kind {
  try {
    return statSync(path).isDirectory() ? 'dir' : 'other';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      // A dangling symlink is "missing" to stat but is not a free name: it points somewhere
      try {
        if (lstatSync(path).isSymbolicLink()) return 'other';
      } catch { /* really missing */ }
      return 'missing';
    }
    return 'other'; // ENOTDIR (a parent is a file), EACCES, ELOOP, ...
  }
}

/** Apply rules 3 and 4 to an already canonical path. Throws with the reason. */
function checkAllowed(path: string, ctx: WorkingDirectoryContext): void {
  const agent = (ctx.mode ?? 'agent') === 'agent';
  const home = canonical(ctx.home);
  const defaultDir = ctx.workspaceDefaultWorkingDir ? canonical(ctx.workspaceDefaultWorkingDir) : undefined;

  if (path === resolve('/') || /^[a-zA-Z]:[\\/]?$/.test(path)) throw new WorkingDirectoryError('The file system root cannot be a project working directory.');

  if (agent) {
    const base = [home, defaultDir].find((b): b is string => !!b && isWithin(b, path));
    if (!base) {
      throw new WorkingDirectoryError(`A project created by an agent can only use a folder inside your home directory${defaultDir ? ' or the workspace default working directory' : ''}. Set other folders in the project's settings.`);
    }
    if (fold(base) === fold(path)) {
      throw new WorkingDirectoryError(`${path} is your ${base === home ? 'home directory' : 'workspace default directory'} itself: choose a folder inside it.`);
    }
    const hidden = segmentsBelow(base, path).find(s => s.startsWith('.'));
    if (hidden) {
      throw new WorkingDirectoryError(`Hidden folders (${hidden}) are not allowed as a project working directory: they hold configuration and credentials.`);
    }
  }

  const guarded: Array<[string, string]> = [['the app config directory', ctx.configDir]];
  ctx.workspaceRoots.forEach(root => guarded.push(['a workspace folder', root]));
  if (agent) ctx.protectedPaths.forEach(p => guarded.push(['a protected path', p]));
  for (const [label, raw] of guarded) {
    const protectedPath = canonical(raw);
    if (isWithin(protectedPath, path)) throw new WorkingDirectoryError(`${path} is ${label} or inside it.`);
    if (isWithin(path, protectedPath)) throw new WorkingDirectoryError(`${path} contains ${label}.`);
  }
}

/**
 * Validate a working directory for a project (rules 1–5). Throws `WorkingDirectoryError`.
 * Does not create anything.
 */
export function validateProjectWorkingDirectory(raw: unknown, ctx: WorkingDirectoryContext): ValidatedWorkingDirectory {
  const expanded = expandWorkingDirectoryInput(raw, ctx.home);
  const resolved = resolvePhysical(expanded);
  if (resolved.opaque) throw new WorkingDirectoryError('That path is a per-process view and cannot be a working directory.');
  const path = resolved.path;
  checkAllowed(path, ctx);
  const kind = kindOf(path);
  if (kind === 'other') throw new WorkingDirectoryError(`${path} is not a directory (a file, a broken link, or a parent is a file).`);
  return { path, exists: kind === 'dir' };
}

/** The directories `path` would add: the missing ancestors, shallowest first. */
function missingChain(path: string): string[] {
  const chain: string[] = [];
  let current = path;
  while (kindOf(current) === 'missing') {
    chain.unshift(current);
    const parent = resolve(current, '..');
    if (parent === current) break;
    current = parent;
  }
  return chain;
}

/**
 * Create a validated directory (`createWorkingDirectory: true`), then validate what is really there.
 * Returns the final canonical path. On a failed re-check, removes the (empty) directories this call
 * created and throws.
 */
export function createValidatedWorkingDirectory(validated: ValidatedWorkingDirectory, ctx: WorkingDirectoryContext): { path: string; created: boolean } {
  if (validated.exists) return { path: validated.path, created: false };
  const chain = missingChain(validated.path);
  if (chain.length > MAX_CREATED_LEVELS) {
    throw new WorkingDirectoryError(`Refusing to create ${chain.length} nested folders at once (limit ${MAX_CREATED_LEVELS}). Create the parent first or pick a closer folder.`);
  }
  const rollback = () => {
    for (const dir of [...chain].reverse()) {
      try { rmdirSync(dir); } catch { /* not ours any more, not empty, or gone: leave it */ }
    }
  };
  try {
    (ctx.mkdir ?? (p => { mkdirSync(p, { recursive: true }); }))(validated.path);
    const after = validateProjectWorkingDirectory(validated.path, ctx);
    if (!after.exists || fold(after.path) !== fold(validated.path)) {
      throw new WorkingDirectoryError('The folder changed while it was being created (a link was swapped in): nothing was bound.');
    }
    return { path: after.path, created: true };
  } catch (error) {
    rollback();
    throw error instanceof WorkingDirectoryError ? error : new WorkingDirectoryError(`Could not create ${validated.path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
