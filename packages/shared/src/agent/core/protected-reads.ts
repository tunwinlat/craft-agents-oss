/**
 * Does a tool call read a protected path (Craft's secrets, the Native Codex profile)? (#20)
 *
 * Craft auto-allows read-only commands (`cat`, `head`, `grep`, ... from permissions/default.json)
 * and read tools (Read, Grep, Glob) without a prompt. Those must not reach the paths from
 * `getProtectedReadPaths()`. This is defence in depth for agent tool calls only: Craft's server
 * reads its own config directly, never through here, and for Codex the real guarantee is the
 * sandbox's deny-read.
 *
 * Matching shell text is best-effort, so it fails toward a hit (a prompt). Each shell word is
 * expanded as the shell would (quotes, backslashes, `~`, `$HOME`/`$VAR` from the environment,
 * `{a,b}`), resolved against the working directory, and compared in literal and real
 * (symlink-resolved) form. A command reads a protected path when a word:
 * - is, or is inside, a protected path, or is a glob that could expand to one or into one;
 * - is an ancestor of a protected path (or a glob that could expand to one) while the command
 *   also recurses (`grep -r`, `rg`, `find`, `tar`, ...), changes directory (`cd`, `pushd`, `-C`)
 *   or uses a variable Craft cannot resolve: from there it can reach inside.
 * A recursive reader in a working directory that contains a protected path counts too.
 */
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isProtectedReadPath, resolveThroughExistingAncestor } from './protected-paths.ts';

export interface ProtectedReadOptions {
  /** From `getProtectedReadPaths()`. */
  protectedPaths: readonly string[];
  /** Where relative paths resolve (the session working directory). */
  cwd: string;
  /** `$VAR` values; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  home?: string;
  platform?: NodeJS.Platform;
}

/** Read tools and the input fields naming what they read (Pi's names included). */
const READ_TOOL_PATH_FIELDS: Record<string, readonly string[]> = {
  Read: ['file_path', 'path'],
  NotebookRead: ['notebook_path'],
  Grep: ['path', 'glob'],
  Glob: ['path', 'pattern'],
  LS: ['path'],
  Ls: ['path'],
  Find: ['path', 'pattern'],
};
/** Read tools that read file contents below the folder they are given. */
const RECURSIVE_READ_TOOLS = new Set(['Grep']);

/** Commands that read file contents below a folder (or the working directory). */
const RECURSIVE_COMMANDS = new Set([
  'rg', 'ag', 'ack', 'find', 'fd', 'fdfind', 'tar', 'bsdtar', 'zip', '7z', '7za', 'rsync', 'cpio', 'xargs', 'rclone',
  'restic', 'borg',
]);
/** Commands that recurse with a flag (-r, -R, --recursive; cp also -a/--archive). */
const RECURSIVE_WITH_FLAG = new Set(['grep', 'egrep', 'fgrep', 'zgrep', 'cp', 'scp']);
const RECURSIVE_FLAG = /^(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive|--dereference-recursive|--directories=recurse|-a|--archive)$/;
/** Words that change where later relative paths resolve. */
const NAVIGATION_WORDS = new Set(['cd', 'pushd', '-C', '--directory', '--cwd', '--chdir']);

const GLOB_CHARS = /[*?[]/;
const MAX_WORDS = 400;
const MAX_BRACE_EXPANSIONS = 64;
/** Stand-ins for a quoted or escaped `$`/`~`, which the shell does not expand. */
const LITERAL_DOLLAR = '\u0001';
const LITERAL_TILDE = '\u0002';

/**
 * The protected path a call would read, or `null`. Only Bash/Monitor commands and read tools are
 * checked; writes are already covered by the Explore/Ask write rules.
 */
export function findProtectedRead(toolName: string, input: Record<string, unknown>, options: ProtectedReadOptions): string | null {
  if (options.protectedPaths.length === 0) return null;
  if (toolName === 'Bash' || toolName === 'Monitor') {
    return typeof input.command === 'string' ? findInCommand(input.command, options) : null;
  }
  const fields = READ_TOOL_PATH_FIELDS[toolName];
  if (!fields) return null;
  const recursive = RECURSIVE_READ_TOOLS.has(toolName);
  const folder = typeof input.path === 'string' && input.path.trim() ? input.path : undefined;
  const words: string[] = [];
  for (const field of fields) {
    const value = input[field];
    if (typeof value !== 'string' || !value.trim()) continue;
    // Glob/Grep patterns are relative to the folder searched.
    words.push((field === 'pattern' || field === 'glob') && folder && !isAbsolute(value) && !value.startsWith('~') ? join(folder, value) : value);
  }
  // Grep without a path searches the working directory.
  if (recursive && !folder) words.push('.');
  for (const word of words) {
    for (const candidate of expandWord(word, options)) {
      if (!candidate.path) continue;
      const match = classify(candidate.path, options);
      if (match.inside) return match.inside;
      if (match.ancestor && (recursive || candidate.opaque)) return match.ancestor;
    }
  }
  return null;
}

function findInCommand(command: string, options: ProtectedReadOptions): string | null {
  const words = lexWords(command).slice(0, MAX_WORDS);
  const names = words.map(word => word.split('/').pop()!);
  const recursive = names.some(name => RECURSIVE_COMMANDS.has(name))
    || (names.some(name => RECURSIVE_WITH_FLAG.has(name)) && words.some(word => RECURSIVE_FLAG.test(word)));
  const navigates = words.some(word => NAVIGATION_WORDS.has(word) || /^--(?:directory|cwd|chdir)=/.test(word));

  let ancestor: string | null = null;
  let opaque = false;
  for (const word of words) {
    if (word.startsWith('-') && !word.includes('=')) continue;
    for (const piece of word.split(/[=:]/)) {
      if (!piece) continue;
      for (const candidate of expandWord(piece, options)) {
        if (candidate.opaque) opaque = true;
        if (!candidate.path) continue;
        const match = classify(candidate.path, options);
        if (match.inside) return match.inside;
        if (match.ancestor) ancestor ??= match.ancestor;
      }
    }
  }
  if (ancestor && (recursive || navigates || opaque)) return ancestor;
  // A recursive reader with no folder (or a relative one) searches the working directory.
  if (recursive) {
    const match = classify(resolve(options.cwd), options);
    if (match.inside || match.ancestor) return match.inside ?? match.ancestor!;
  }
  return null;
}

/**
 * Shell words, approximately: quotes removed (single-quoted and escaped `$`/`~` kept literal),
 * split at unquoted whitespace and operators. Splitting more than the shell does only adds words.
 */
function lexWords(command: string): string[] {
  const words: string[] = [];
  let word = '';
  let quote: '"' | "'" | null = null;
  const flush = () => { if (word) words.push(word); word = ''; };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else word += ch === '$' ? LITERAL_DOLLAR : ch === '~' ? LITERAL_TILDE : ch;
      continue;
    }
    if (ch === '\\' && i + 1 < command.length) {
      const next = command[++i]!;
      word += next === '$' ? LITERAL_DOLLAR : next === '~' ? LITERAL_TILDE : next === '\n' ? '' : next;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else word += ch === '~' ? LITERAL_TILDE : ch;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (/[\s;|&<>()`]/.test(ch)) { flush(); continue; }
    word += ch;
  }
  flush();
  return words;
}

interface Candidate {
  /** Absolute, possibly a glob; absent when the word was only an unknown variable. */
  path?: string;
  /** It used a variable (or `~user`) Craft could not resolve. */
  opaque: boolean;
}

/** Expand `~`, `$HOME`, `$VAR`/`${VAR}` and `{a,b}`, then resolve against the working directory. */
function expandWord(word: string, options: ProtectedReadOptions): Candidate[] {
  const home = options.home ?? homedir();
  const env = options.env ?? process.env;
  let opaque = false;
  let text = word.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (_, braced: string | undefined, bare: string | undefined) => {
    const name = braced ?? bare!;
    const value = name === 'HOME' ? home : env[name];
    if (value) return value;
    opaque = true;
    return '*';
  });
  // Other expansions (`$1`, `$@`, `${x:-y}`, `$(...)`) could be anything.
  if (text.includes('$')) {
    opaque = true;
    text = text.replace(/\$\{[^}]*\}|\$[^/]*/g, '*');
  }
  if (text === '~' || text.startsWith('~/')) text = home + text.slice(1);
  else if (text.startsWith('~')) opaque = true; // `~user`: someone's home folder
  text = text.replaceAll(LITERAL_DOLLAR, '$').replaceAll(LITERAL_TILDE, '~');
  return expandBraces(text).map(expanded => {
    // A word that was only an unknown variable could be any path: it counts as opaque, not a match.
    if (opaque && /^[*/]*$/.test(expanded)) return { opaque };
    // An unknown leading variable could be any absolute folder.
    const path = opaque && expanded.startsWith('*') ? `${sep}**${sep}${expanded}` : resolve(options.cwd, expanded);
    return { path, opaque };
  });
}

/** `a{b,c}d` → `abd`, `acd` (nested and repeated groups; capped, the rest kept as globs). */
function expandBraces(text: string): string[] {
  const results: string[] = [];
  const queue = [text];
  while (queue.length && results.length + queue.length <= MAX_BRACE_EXPANSIONS) {
    const current = queue.shift()!;
    const match = /\{([^{}]*,[^{}]*)\}/.exec(current);
    if (!match) {
      results.push(current);
      continue;
    }
    for (const option of match[1]!.split(',')) {
      queue.push(current.slice(0, match.index) + option + current.slice(match.index + match[0].length));
    }
  }
  for (const rest of queue) results.push(rest.replace(/\{[^{}]*\}/g, '*'));
  return results;
}

interface Classification {
  /** The protected path this is, is inside, or could expand into. */
  inside?: string;
  /** A protected path below this (or below something this could expand to). */
  ancestor?: string;
}

function classify(path: string, options: ProtectedReadOptions): Classification {
  const platform = options.platform ?? process.platform;
  const fold = (p: string) => (platform === 'darwin' || platform === 'win32' ? p.toLowerCase() : p);
  if (!GLOB_CHARS.test(path)) {
    if (isProtectedReadPath(path, options.protectedPaths, { cwd: options.cwd, platform })) return { inside: path };
    const forms = [...new Set([path, resolveThroughExistingAncestor(path)])].map(fold);
    const below = options.protectedPaths.find(root => forms.some(form => isStrictlyWithin(fold(root), form)));
    return below ? { ancestor: below } : {};
  }
  // A glob: resolve its literal leading folders through symlinks, then match segment by segment.
  const segments = path.split(sep);
  const firstGlob = segments.findIndex(segment => GLOB_CHARS.test(segment));
  const prefix = segments.slice(0, firstGlob).join(sep) || sep;
  const patterns = [...new Set([path, join(resolveThroughExistingAncestor(prefix), ...segments.slice(firstGlob))])].map(fold);
  let ancestor: string | undefined;
  for (const root of options.protectedPaths) {
    for (const pattern of patterns) {
      const result = matchGlob(pattern.split(sep).filter(Boolean), fold(root).split(sep).filter(Boolean));
      if (result === 'inside') return { inside: root };
      if (result === 'ancestor') ancestor ??= root;
    }
  }
  return ancestor ? { ancestor } : {};
}

function isStrictlyWithin(path: string, base: string): boolean {
  const rel = relative(base, path);
  return !!rel && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

type GlobMatch = 'inside' | 'ancestor' | null;

/**
 * Could `pattern` (glob segments) match `target` or something inside it ('inside'), or only one of
 * its ancestors ('ancestor')? `[...]` classes count as any one character (over-matching).
 */
export function matchGlob(pattern: readonly string[], target: readonly string[]): GlobMatch {
  const memo = new Map<string, GlobMatch>();
  const best = (a: GlobMatch, b: GlobMatch): GlobMatch => (a === 'inside' || b === 'inside' ? 'inside' : a ?? b);
  const go = (i: number, j: number): GlobMatch => {
    const key = `${i},${j}`;
    const cached = memo.get(key);
    if (cached !== undefined || memo.has(key)) return cached ?? null;
    let result: GlobMatch;
    if (j === target.length) result = 'inside'; // all of target matched: the rest is inside it
    else if (i === pattern.length) result = 'ancestor'; // the pattern stops above target
    else if (pattern[i] === '**') result = best(go(i + 1, j), go(i, j + 1)); // zero or more segments
    else result = segmentMatches(pattern[i]!, target[j]!) ? go(i + 1, j + 1) : null;
    memo.set(key, result);
    return result;
  };
  return go(0, 0);
}

function segmentMatches(pattern: string, segment: string): boolean {
  if (!GLOB_CHARS.test(pattern)) return pattern === segment;
  const regex = pattern
    .replace(/\[[^\]]*\]?/g, '\u0000')
    .replace(/[.+^${}()|\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.')
    .replace(/\u0000/g, '.');
  return new RegExp(`^${regex}$`, 's').test(segment);
}
