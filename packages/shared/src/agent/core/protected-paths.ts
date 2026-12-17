/**
 * Paths that commands an agent runs must never read: Craft's secrets and the Native Codex profile.
 *
 * One source for both consumers: the deny-read entries of the Codex permission profiles
 * (native-codex-agent.ts) and Craft's own read-only auto-allow check. Craft's server process reads
 * all of these itself; only commands run for an agent are restricted.
 *
 * The config dir is default-deny at its top level: every entry is protected except the few that
 * agents legitimately read (CONFIG_DIR_READABLE_ENTRIES), so a new secret file there is covered
 * without a code change. Well-known secret names are listed even before they exist. Each path is
 * returned in its literal and its real (symlink-resolved) form.
 */
import { readdirSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { resolvePhysical, resolvePhysicalPath, type PathCache } from './physical-path.ts';

/** Top-level config-dir entries agents may read: workspaces (sessions, skills, sources), docs, UI config. */
export const CONFIG_DIR_READABLE_ENTRIES: readonly string[] = Object.freeze([
  'workspaces', 'docs', 'permissions', 'themes', 'tool-icons',
]);

/** Secret (or private) config-dir entries, protected even when they don't exist yet. */
export const CONFIG_DIR_KNOWN_PROTECTED_ENTRIES: readonly string[] = Object.freeze([
  'codex', 'credentials.enc',
  // Migration backups of the old credentials format (they still hold the old secrets). Other
  // siblings (`credentials.enc.legacy-craft-vN.<hash>.bak`, `credentials.enc.corrupt-*`,
  // `credentials.enc.*.tmp`) are covered by the default-deny listing of the config dir.
  'credentials.enc.legacy-craft-v1.bak', 'credentials.enc.legacy-craft-v2.bak',
  'config.json', 'config-defaults.json', 'drafts.json', 'preferences.json', 'logs', 'run', '.server.lock',
]);

export interface ProtectedReadPathsInput {
  /** Craft's config dir (CRAFT_CONFIG_DIR). */
  configDir: string;
  /** The Native Codex profile (CODEX_HOME), when Codex is set up; may live outside the config dir. */
  codexHome?: string;
  /** systemd `$CREDENTIALS_DIRECTORY` of the server, when set. */
  credentialsDir?: string;
  /**
   * Registered workspace roots. Only those outside the config dir matter: the messaging gateway's
   * legacy storage (`<root>/messaging`) can still hold the WhatsApp linked-device keys there.
   */
  workspaceRoots?: readonly string[];
}

/**
 * WhatsApp linked-device (Baileys) auth state, relative to a workspace's messaging dir. It sits
 * under the otherwise readable `workspaces/` entry, so it is listed on its own. The worker reads
 * it with plain fs calls, which these checks never touch.
 */
export const MESSAGING_PROTECTED_SUBPATH: readonly string[] = Object.freeze(['messaging', 'whatsapp-auth']);

/**
 * `path` as the kernel resolves it: segment by segment on disk, so `..` goes to the real parent
 * of a symlink and a dangling symlink is followed (`physical-path.ts`). The part that does not
 * exist is appended as written.
 */
export function resolveThroughExistingAncestor(path: string): string {
  return resolvePhysicalPath(path);
}

/**
 * Absolute paths whose contents agent commands must not read (files or whole directories), in
 * literal and real form, sorted and de-duplicated. Reads the config dir's top-level listing (call
 * it again to pick up new entries).
 */
export function getProtectedReadPaths(input: ProtectedReadPathsInput): string[] {
  const out = new Set<string>();
  const add = (path: string | undefined) => {
    if (!path || !isAbsolute(path)) return;
    const literal = resolve(path);
    out.add(literal);
    out.add(resolveThroughExistingAncestor(literal));
  };

  const configDir = input.configDir;
  if (configDir && isAbsolute(configDir)) {
    const readable = new Set(CONFIG_DIR_READABLE_ENTRIES);
    const names = new Set(CONFIG_DIR_KNOWN_PROTECTED_ENTRIES);
    try {
      for (const name of readdirSync(configDir)) names.add(name);
    } catch {
      // Missing or unreadable: the known names still apply.
    }
    for (const name of names) {
      if (!readable.has(name)) add(join(configDir, name));
    }
  }
  // WhatsApp auth state: one per workspace dir under the config dir (enumerated like the top level,
  // so a workspace created later is covered at the next call), and the legacy `<root>/messaging`.
  if (configDir && isAbsolute(configDir)) {
    try {
      for (const id of readdirSync(join(configDir, 'workspaces'))) {
        add(join(configDir, 'workspaces', id, ...MESSAGING_PROTECTED_SUBPATH));
      }
    } catch {
      // No workspaces dir yet.
    }
  }
  for (const root of input.workspaceRoots ?? []) {
    if (root && isAbsolute(root)) add(join(root, ...MESSAGING_PROTECTED_SUBPATH));
  }
  add(input.codexHome);
  add(input.credentialsDir);
  return [...out].sort();
}

function isWithin(path: string, root: string, caseInsensitive: boolean): boolean {
  const a = caseInsensitive ? path.toLowerCase() : path;
  const b = caseInsensitive ? root.toLowerCase() : root;
  if (a === b) return true;
  const rel = relative(b, a);
  return !!rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * Whether reading `path` would reach a protected path (or something inside one). `path` is checked
 * as written (resolved against the cwd) and through the real path of its nearest existing ancestor,
 * so symlinks and not-yet-existing names are covered. Case-insensitive on macOS and Windows.
 */
export function isProtectedReadPath(
  path: string,
  protectedPaths: readonly string[],
  options: { cwd?: string; platform?: NodeJS.Platform; cache?: PathCache } = {},
): boolean {
  const platform = options.platform ?? process.platform;
  const caseInsensitive = platform === 'darwin' || platform === 'win32';
  const cwd = options.cwd ?? process.cwd();
  const literal = resolve(cwd, path);
  // Resolved on disk before `..` is applied: `/proc/self/cwd/../../x` and `<link>/../x` go where
  // the kernel goes. A per-process path (`/proc/self/...`, `/dev/fd/...`) describes the server,
  // not the agent's shell, so it cannot be judged: treated as protected.
  const physical = resolvePhysical(path, { cwd, cache: options.cache });
  if (physical.opaque) return true;
  return protectedPaths.some(root => isWithin(literal, root, caseInsensitive) || isWithin(physical.path, root, caseInsensitive));
}
