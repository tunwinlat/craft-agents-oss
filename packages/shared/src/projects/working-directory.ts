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
 * 4b. Platform rules: `~/Library` on macOS; `~/AppData`, `%APPDATA%`, `%LOCALAPPDATA%` and the PowerShell
 *    profile folders (`~/Documents/PowerShell`, `~/Documents/WindowsPowerShell`, also under `~/OneDrive`)
 *    on Windows (login/startup persistence); on Windows any 8.3 short-name segment (`CRAFT-~1`), which hides a
 *    leading dot. Case-insensitive on those platforms. The deepest existing ancestor is passed through
 *    the native realpath, which expands short names and fixes case.
 * 6. `mkdir` only on request, with the result re-validated afterwards (a race on a symlinked
 *    intermediate component); what this call created is removed again if the re-check fails.
 *
 * Pure of app state: everything it needs about the install comes in through the context.
 */

import { lstatSync, mkdirSync, realpathSync, rmdirSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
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
  /** The platform whose rules apply. Defaults to the host's; a seam so every platform's rules are testable on one host. */
  platform?: NodeJS.Platform;
  /** Environment for `%APPDATA%` / `%LOCALAPPDATA%` (Windows). Defaults to `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Native realpath of an existing path (expands 8.3 names, fixes case). Defaults to `realpathSync.native`. */
  realpath?: (path: string) => string;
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

/** Windows and macOS file systems compare names without case by default. */
export function isCaseInsensitivePlatform(platform: NodeJS.Platform): boolean {
  return platform === 'win32' || platform === 'darwin';
}

const platformOf = (ctx: Pick<WorkingDirectoryContext, 'platform'>): NodeJS.Platform => ctx.platform ?? process.platform;

const foldFor = (platform: NodeJS.Platform) => (p: string): string => (isCaseInsensitivePlatform(platform) ? p.toLowerCase() : p);

/**
 * Locations an agent may never bind because they run code at login: `~/Library` on macOS (LaunchAgents),
 * `~/AppData`, `%APPDATA%` and `%LOCALAPPDATA%` on Windows (the Startup folder). Pure.
 */
export function platformDeniedRoots(home: string, platform: NodeJS.Platform, env: Readonly<Record<string, string | undefined>> = {}): string[] {
  if (platform === 'darwin') return [join(home, 'Library')];
  if (platform === 'win32') {
    // PowerShell profile folders run code at every shell start (also when Documents is redirected to OneDrive)
    const profiles = ['Documents', join('OneDrive', 'Documents')].flatMap(docs =>
      ['PowerShell', 'WindowsPowerShell'].map(name => join(home, docs, name)));
    return [join(home, 'AppData'), env.APPDATA, env.LOCALAPPDATA, ...profiles].filter((p): p is string => !!p && isAbsolute(p));
  }
  return [];
}

/** True when a Windows path has an 8.3 short-name segment (`CRAFT-~1`, `SSH~1`). Always false elsewhere. Pure. */
export function hasShortNameSegment(path: string, platform: NodeJS.Platform): boolean {
  return platform === 'win32' && path.split(/[\\/]+/).some(segment => /~\d/.test(segment));
}

/**
 * Canonical form of a path: the part that exists goes through the native realpath (symlinks, 8.3 short
 * names and case on case-insensitive file systems), the part that does not is appended as written.
 * Pure of host state apart from the injected `realpath` and `exists`.
 */
export function canonicalizeDeepest(
  path: string,
  realpath: (p: string) => string = p => realpathSync.native(p),
  exists: (p: string) => boolean = p => { try { lstatSync(p); return true; } catch { return false; } },
): string {
  const rest: string[] = [];
  let current = path;
  while (!exists(current)) {
    const parent = dirname(current);
    if (parent === current) return path;
    rest.unshift(current.slice(parent.length).replace(/^[\\/]+/, ''));
    current = parent;
  }
  let real: string;
  try {
    real = realpath(current);
  } catch {
    return path; // cannot be resolved (dangling, permissions): keep the physical path already computed
  }
  return rest.length ? join(real, ...rest) : real;
}

function canonical(path: string, ctx: WorkingDirectoryContext): string {
  return canonicalizeDeepest(resolvePhysical(path).path, ctx.realpath);
}

/** `target` is `base` or inside it. Both canonical. */
function isWithin(base: string, target: string, platform: NodeJS.Platform): boolean {
  const fold = foldFor(platform);
  const rel = relative(fold(base), fold(target));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** `rel` of target below base (both canonical, target inside base), split into segments. */
function segmentsBelow(base: string, target: string, platform: NodeJS.Platform): string[] {
  // Fold both sides: on a case-insensitive platform `C:\\Users\\Me` and `c:\\users\\me\\x` are the same place
  const fold = foldFor(platform);
  const rel = relative(fold(base), fold(target));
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
  const platform = platformOf(ctx);
  const fold = foldFor(platform);
  const home = canonical(ctx.home, ctx);
  const defaultDir = ctx.workspaceDefaultWorkingDir ? canonical(ctx.workspaceDefaultWorkingDir, ctx) : undefined;

  if (path === resolve('/') || /^[a-zA-Z]:[\\/]?$/.test(path)) throw new WorkingDirectoryError('The file system root cannot be a project working directory.');

  if (agent) {
    const base = [home, defaultDir].find((b): b is string => !!b && isWithin(b, path, platform));
    if (!base) {
      throw new WorkingDirectoryError(`A project created by an agent can only use a folder inside your home directory${defaultDir ? ' or the workspace default working directory' : ''}. Set other folders in the project's settings.`);
    }
    if (fold(base) === fold(path)) {
      throw new WorkingDirectoryError(`${path} is your ${base === home ? 'home directory' : 'workspace default directory'} itself: choose a folder inside it.`);
    }
    const hidden = segmentsBelow(base, path, platform).find(s => s.startsWith('.'));
    if (hidden) {
      throw new WorkingDirectoryError(`Hidden folders (${hidden}) are not allowed as a project working directory: they hold configuration and credentials.`);
    }
  }

  const guarded: Array<[string, string]> = [['the app config directory', ctx.configDir]];
  ctx.workspaceRoots.forEach(root => guarded.push(['a workspace folder', root]));
  if (agent) {
    ctx.protectedPaths.forEach(p => guarded.push(['a protected path', p]));
    platformDeniedRoots(ctx.home, platform, ctx.env ?? process.env).forEach(p => guarded.push(['a system location that runs programs at login', p]));
  }
  for (const [label, raw] of guarded) {
    const protectedPath = canonical(raw, ctx);
    if (isWithin(protectedPath, path, platform)) throw new WorkingDirectoryError(`${path} is ${label} or inside it.`);
    if (isWithin(path, protectedPath, platform)) throw new WorkingDirectoryError(`${path} contains ${label}.`);
  }
}

/**
 * Validate a working directory for a project (rules 1–5). Throws `WorkingDirectoryError`.
 * Does not create anything.
 */
export function validateProjectWorkingDirectory(raw: unknown, ctx: WorkingDirectoryContext): ValidatedWorkingDirectory {
  const expanded = expandWorkingDirectoryInput(raw, ctx.home);
  const platform = platformOf(ctx);
  // 8.3 short names (CRAFT-~1) hide a leading dot and defeat name comparisons: refuse them outright
  if (hasShortNameSegment(expanded, platform)) {
    throw new WorkingDirectoryError('Windows short (8.3) folder names such as "NAME~1" are not allowed: use the full folder name.');
  }
  const resolved = resolvePhysical(expanded);
  if (resolved.opaque) throw new WorkingDirectoryError('That path is a per-process view and cannot be a working directory.');
  if (hasShortNameSegment(resolved.path, platform)) {
    throw new WorkingDirectoryError('Windows short (8.3) folder names such as "NAME~1" are not allowed: use the full folder name.');
  }
  // The native realpath on the deepest existing ancestor expands short names and fixes case;
  // what is checked and stored is that canonical path
  const path = canonicalizeDeepest(resolved.path, ctx.realpath);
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
    const fold = foldFor(platformOf(ctx));
    if (!after.exists || fold(after.path) !== fold(validated.path)) {
      throw new WorkingDirectoryError('The folder changed while it was being created (a link was swapped in): nothing was bound.');
    }
    return { path: after.path, created: true };
  } catch (error) {
    rollback();
    throw error instanceof WorkingDirectoryError ? error : new WorkingDirectoryError(`Could not create ${validated.path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
