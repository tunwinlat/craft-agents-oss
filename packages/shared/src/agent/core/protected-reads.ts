/**
 * Does a tool call read a protected path (Craft's secrets, the Native Codex profile)? (#20)
 *
 * Craft auto-allows read-only commands (`cat`, `head`, `grep`, ... from permissions/default.json)
 * and read tools (Read, Grep, Glob) without a prompt, and runs some session tools (call_llm
 * attachments) in its own process. None of those may reach the paths from
 * `getProtectedReadPaths()`. This is defence in depth for agent tool calls only: Craft's server
 * reads its own config directly, never through here, and for Codex commands the real guarantee is
 * the sandbox's deny-read.
 *
 * Matching shell text is best-effort, so it fails toward a hit (a prompt):
 * - The command is split into simple commands at `&&`, `||`, `;`, `|`, `&`, newlines and
 *   parentheses, and the working directory is followed through each `cd`/`pushd` (bare `cd` is
 *   HOME). Every directory the command may be in is kept, so a `cd` in a subshell or pipeline
 *   cannot hide the original one. After `cd -`, `popd` or a `cd` to something Craft cannot resolve,
 *   the directory is unknown and every later relative path argument counts as a hit.
 * - Quoted strings that contain a command (`bash -c "cd .. && cat x"`) are checked as commands too.
 * - Words are expanded like the shell: quotes and escapes, `~`, `~+` (cwd), `$HOME`, `$PWD` (cwd),
 *   `$VAR` from the environment, `{a,b}`. `~-`, `$OLDPWD` and other unknown expansions are opaque.
 * - Paths are compared as written and as the kernel resolves them on disk (`..` after symlinks,
 *   dangling links followed). Per-process paths (`/proc/self/cwd/...`, `/dev/fd/...`) describe the
 *   server, not the agent's shell: they count as hits.
 * - A word that is, or is inside, a protected path, or a glob that could expand into one, is a hit.
 *   A word that is an ancestor of one is a hit when the command recurses (`grep -r`, `rg`, `find`,
 *   `tar`, ...), uses `-C <dir>`, or uses a variable Craft cannot resolve. A recursive search in a
 *   working directory above a protected path is a hit.
 * - The check has a budget (command size and paths compared): a call over it counts as a hit, so a
 *   huge command cannot stall the server or slip through.
 */
import { homedir } from 'node:os';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { createPathCache, resolvePhysical, type PathCache } from './physical-path.ts';

export interface ProtectedReadOptions {
  /** From `getProtectedReadPaths()`. */
  protectedPaths: readonly string[];
  /** Where relative paths resolve (the session working directory). */
  cwd: string;
  /** The session folder: where relative `call_llm` attachments resolve (defaults to `cwd`). */
  sessionDir?: string;
  /** `$VAR` values; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  home?: string;
  platform?: NodeJS.Platform;
  /** Override the budget (tests). */
  budget?: Partial<ProtectedReadBudget>;
}

export interface ProtectedReadBudget {
  /** Longest command (or total tool path text) checked, in characters. */
  maxChars: number;
  /** Most candidate paths compared in one call. */
  maxCandidates: number;
}

export const DEFAULT_PROTECTED_READ_BUDGET: ProtectedReadBudget = { maxChars: 32 * 1024, maxCandidates: 2000 };

export type ProtectedReadReason =
  /** Names a protected path, or a glob that could expand into one. */
  | 'protected'
  /** Recurses into (or `-C`s to) a folder above a protected path. */
  | 'ancestor'
  /** A recursive search of a working directory above a protected path. */
  | 'working-directory'
  /** Where it reads cannot be known (`cd -`, `popd`, `/proc/self/...`, `~-`). */
  | 'unresolvable'
  /** Over the check's budget. */
  | 'too-complex';

export interface ProtectedReadHit {
  reason: ProtectedReadReason;
  /** The protected path (or, for `working-directory`, the directory searched). */
  path: string;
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

/**
 * Session tools whose file paths the server reads itself (and sends to a model or another
 * session): checked like read tools, before call_llm's intercept runs.
 */
const SESSION_TOOL_PATHS: Record<string, (input: Record<string, unknown>) => string[]> = {
  mcp__session__call_llm: input => attachmentPaths(input.attachments),
  mcp__session__spawn_session: input => attachmentPaths(input.attachments),
  mcp__session__send_agent_message: input => attachmentPaths(input.attachments),
  mcp__session__edit_image: input => imagePath(input.image),
  mcp__session__generate_video: input => imagePath(input.image),
};

function attachmentPaths(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(entry => {
    const path = typeof entry === 'string' ? entry : typeof entry === 'object' && entry ? (entry as { path?: unknown }).path : undefined;
    return typeof path === 'string' && path.trim() ? [path] : [];
  });
}

function imagePath(value: unknown): string[] {
  return typeof value === 'string' && value.trim() && value.trim() !== 'last' ? [value.trim()] : [];
}

/** Commands that read file contents below a folder (or the working directory). */
const RECURSIVE_COMMANDS = new Set([
  'rg', 'ag', 'ack', 'find', 'fd', 'fdfind', 'tar', 'bsdtar', 'zip', '7z', '7za', 'rsync', 'cpio', 'xargs', 'rclone',
  'restic', 'borg',
]);
/** Commands that recurse with a flag (-r, -R, --recursive; cp also -a/--archive). */
const RECURSIVE_WITH_FLAG = new Set(['grep', 'egrep', 'fgrep', 'zgrep', 'cp', 'scp']);
const RECURSIVE_FLAG = /^(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive|--dereference-recursive|--directories=recurse|-a|--archive)$/;
/** Flags whose value is a directory the command runs in (`git -C`, `tar -C`, `make --directory=`). */
const DIRECTORY_FLAGS = new Set(['-C', '--directory', '--cwd', '--chdir']);
const DIRECTORY_FLAG_WITH_VALUE = /^--(?:directory|cwd|chdir)=(.*)$/;
const CHANGE_DIRECTORY = new Set(['cd', 'pushd', 'chdir']);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
/** Shell reserved words that can stand before a command (`{ cd ..; }`, `! cd ..`, `if cd ..`). */
const RESERVED_WORDS = new Set([
  '{', '}', '!', 'time', 'if', 'then', 'else', 'elif', 'fi', 'while', 'until', 'for', 'select', 'do', 'done',
  'case', 'esac', 'in', 'coproc', '[[', ']]',
]);
/** Builtins that run the next word as a builtin in this shell: a `cd` behind them still moves it. */
const BUILTIN_PREFIXES = new Set(['command', 'builtin']);
/**
 * Programs that run the command after their options (and a fixed number of operands). A `cd` behind
 * them runs in a child and cannot move the shell, but it is followed anyway (that only adds a
 * possible directory). Their path arguments are checked like any other word.
 */
const COMMAND_WRAPPERS: Record<string, number> = {
  exec: 0, nohup: 0, env: 0, nice: 0, timeout: 1, stdbuf: 0, xargs: 0, sudo: 0, doas: 0, setsid: 0, ionice: 0,
  chroot: 1, taskset: 1, flock: 1, strace: 0, ltrace: 0, watch: 0, unbuffer: 0, caffeinate: 0, nsenter: 0,
  firejail: 0, runuser: 0, chrt: 1, numactl: 0, prlimit: 0, systemd_run: 0, 'systemd-run': 0,
};
/** A loop or function in the command: a `cd` in its body may run any number of times, or never. */
const LOOP_OR_FUNCTION = /(?:^|[\s;&|(){}])(?:for|while|until|select|function)\s|[A-Za-z_][\w-]*\s*\(\s*\)/;

const GLOB_CHARS = /[*?[]/;
const MAX_BRACE_EXPANSIONS = 64;
const MAX_NESTING = 3;
/** Most working directories followed at once; more is treated as unknown. */
const MAX_DIRECTORIES = 16;
/** Stand-ins for a quoted or escaped `$`/`~`, which the shell does not expand. */
const LITERAL_DOLLAR = '\u0001';
const LITERAL_TILDE = '\u0002';

class OverBudget extends Error {}

/** State for one check: the budget and the file-system lookups made so far. */
interface Run {
  options: ProtectedReadOptions;
  roots: readonly string[];
  foldedRoots: readonly string[];
  /** Segments of each folded root, for glob matching. */
  rootSegments: readonly string[][];
  fold: (path: string) => string;
  cache: PathCache;
  /** Paths already compared in this call (repeats cost nothing). */
  seen: Map<string, Classification>;
  candidates: number;
  maxCandidates: number;
  home: string;
  env: NodeJS.ProcessEnv;
}

function startRun(options: ProtectedReadOptions): Run {
  const platform = options.platform ?? process.platform;
  const fold = platform === 'darwin' || platform === 'win32' ? (p: string) => p.toLowerCase() : (p: string) => p;
  return {
    options,
    roots: options.protectedPaths,
    foldedRoots: options.protectedPaths.map(fold),
    rootSegments: options.protectedPaths.map(root => fold(root).split(sep).filter(Boolean)),
    fold,
    cache: createPathCache(),
    seen: new Map(),
    candidates: 0,
    maxCandidates: options.budget?.maxCandidates ?? DEFAULT_PROTECTED_READ_BUDGET.maxCandidates,
    home: options.home ?? homedir(),
    env: options.env ?? process.env,
  };
}

/**
 * Whether a call reads a protected path, and why; `null` when it does not. Bash/Monitor commands,
 * read tools and session tools that read files in the server are checked; writes are covered by
 * the Explore/Ask write rules.
 */
export function findProtectedRead(toolName: string, input: Record<string, unknown>, options: ProtectedReadOptions): ProtectedReadHit | null {
  if (options.protectedPaths.length === 0) return null;
  const maxChars = options.budget?.maxChars ?? DEFAULT_PROTECTED_READ_BUDGET.maxChars;
  const run = startRun(options);
  try {
    if (toolName === 'Bash' || toolName === 'Monitor') {
      if (typeof input.command !== 'string') return null;
      if (input.command.length > maxChars) return { reason: 'too-complex', path: options.cwd };
      return checkCommand(input.command, { known: [resolve(options.cwd)], unknown: false }, run, 0).hit;
    }
    const sessionPaths = SESSION_TOOL_PATHS[toolName];
    if (sessionPaths) {
      const paths = sessionPaths(input);
      if (paths.join('').length > maxChars) return { reason: 'too-complex', path: options.cwd };
      // call_llm resolves relative attachments in the session folder, the media tools in the cwd.
      const base = toolName === 'mcp__session__call_llm' ? options.sessionDir ?? options.cwd : options.cwd;
      return checkToolPaths(paths, base, false, run);
    }
    const fields = READ_TOOL_PATH_FIELDS[toolName];
    if (!fields) return null;
    const folder = typeof input.path === 'string' && input.path.trim() ? input.path : undefined;
    const words: string[] = [];
    for (const field of fields) {
      const value = input[field];
      if (typeof value !== 'string' || !value.trim()) continue;
      // Glob/Grep patterns are relative to the folder searched.
      words.push((field === 'pattern' || field === 'glob') && folder && !isAbsolute(value) && !value.startsWith('~') ? join(folder, value) : value);
    }
    if (words.join('').length > maxChars) return { reason: 'too-complex', path: options.cwd };
    const recursive = RECURSIVE_READ_TOOLS.has(toolName);
    // Grep without a path searches the working directory.
    if (recursive && !folder) words.push('.');
    return checkToolPaths(words, options.cwd, recursive, run);
  } catch {
    // Over the budget, or anything unexpected: fail closed.
    return { reason: 'too-complex', path: options.cwd };
  }
}

function checkToolPaths(words: string[], base: string, recursive: boolean, run: Run): ProtectedReadHit | null {
  const dirs: Directories = { known: [resolve(base)], unknown: false };
  for (const word of words) {
    for (const candidate of expandWord(word, dirs, run)) {
      if (candidate.unresolvable) return { reason: 'unresolvable', path: word };
      if (!candidate.path) continue;
      const match = classify(candidate.path, run);
      if (match.opaque) return { reason: 'unresolvable', path: word };
      if (match.inside) return { reason: 'protected', path: match.inside };
      if (match.ancestor && (recursive || candidate.opaque)) {
        return resolve(candidate.path) === resolve(base)
          ? { reason: 'working-directory', path: base }
          : { reason: 'ancestor', path: match.ancestor };
      }
    }
  }
  return null;
}

/** The working directories a command may be in at some point. */
interface Directories {
  known: string[];
  /** It may also be somewhere Craft cannot know. */
  unknown: boolean;
}

interface CommandResult {
  hit: ProtectedReadHit | null;
  dirs: Directories;
}

function checkCommand(command: string, start: Directories, run: Run, depth: number): CommandResult {
  const dirs: Directories = { known: [...start.known], unknown: start.unknown };
  let ancestor: string | null = null;
  let opaque = false;
  let recursiveAnywhere = false;
  let navigatesAnywhere = false;

  const loopy = LOOP_OR_FUNCTION.test(command);
  // CDPATH makes `cd name` search other folders.
  let cdpath = !!run.env.CDPATH;
  for (const words of simpleCommands(command)) {
    if (words.some(word => /^CDPATH=/.test(word.text))) cdpath = true;
    const index = commandStart(words);
    const name = words[index] ? basename(words[index]!.text) : '';
    const args = words.slice(index + 1);
    const wrappers = words.slice(0, index).map(word => basename(word.text));

    if (CHANGE_DIRECTORY.has(name)) {
      const targets = args.map(w => w.text).filter(t => t === '-' || !t.startsWith('-'));
      changeDirectory(targets, dirs, run);
      // In a loop or function body, or searched through CDPATH: where it ends up is unknown.
      if (loopy || (cdpath && targets[0] !== undefined && !/^(?:\/|~|\.\.?(?:\/|$))/.test(targets[0]))) dirs.unknown = true;
      continue;
    }
    if (name === 'popd') {
      dirs.unknown = true;
      continue;
    }
    if (name === 'eval') {
      // eval runs its (unquoted) arguments as a command: check them as one, and after a cd or an
      // expansion inside it, the directory is unknown.
      const script = args.map(word => word.text).join(' ');
      if (depth < MAX_NESTING) {
        const nested = checkCommand(script, dirs, run, depth + 1);
        if (nested.hit) return nested;
      }
      if (/\b(?:cd|pushd|popd)\b|[$`]/.test(script)) dirs.unknown = true;
      continue;
    }

    // Recursion is judged from every word, so a wrapper (`sudo -u x rg ...`) cannot hide it.
    const recursive = words.some(word => RECURSIVE_COMMANDS.has(basename(word.text)))
      || (words.some(word => RECURSIVE_WITH_FLAG.has(basename(word.text))) && words.some(word => RECURSIVE_FLAG.test(word.text)));
    if (recursive) recursiveAnywhere = true;
    // `-C <dir>`: the command runs (and resolves relative paths) there too.
    const local: Directories = { known: [...dirs.known], unknown: dirs.unknown };
    const all = words.slice(1);
    const sudo = wrappers.includes('sudo') || name === 'sudo';
    for (let i = 0; i < all.length; i++) {
      const flag = all[i]!.text;
      const flagged = DIRECTORY_FLAGS.has(flag) || (sudo && flag === '-D') ? all[i + 1]?.text : DIRECTORY_FLAG_WITH_VALUE.exec(flag)?.[1];
      if (flagged !== undefined) {
        navigatesAnywhere = true;
        changeDirectory([flagged], local, run);
      }
    }

    const checked = [...words.slice(0, index), ...args];
    for (const word of checked) {
      // A quoted string that holds a command (`sh -c "cd .. && cat x"`) is checked as one.
      if (word.quoted && /[\s;&|]/.test(word.text) && depth < MAX_NESTING) {
        const nested = checkCommand(word.text, local, run, depth + 1);
        if (nested.hit) return nested;
      }
      if (word.text.startsWith('-') && !word.text.includes('=')) continue;
      for (const piece of word.text.split(/[=:]/)) {
        if (!piece) continue;
        for (const candidate of expandWord(piece, local, run)) {
          if (candidate.unresolvable) return { hit: { reason: 'unresolvable', path: piece }, dirs };
          if (candidate.opaque) opaque = true;
          if (!candidate.path) continue;
          const match = classify(candidate.path, run);
          if (match.opaque) return { hit: { reason: 'unresolvable', path: piece }, dirs };
          if (match.inside) return { hit: { reason: 'protected', path: match.inside }, dirs };
          if (match.ancestor) ancestor ??= match.ancestor;
        }
      }
    }

    // A recursive reader with no folder (or a relative one) searches its working directory.
    if (recursive) {
      if (local.unknown) return { hit: { reason: 'unresolvable', path: name }, dirs };
      for (const dir of local.known) {
        const match = classify(dir, run);
        if (match.opaque) return { hit: { reason: 'unresolvable', path: dir }, dirs };
        if (match.inside) return { hit: { reason: 'protected', path: match.inside }, dirs };
        if (match.ancestor) return { hit: { reason: 'working-directory', path: dir }, dirs };
      }
    }
  }
  if (ancestor && (recursiveAnywhere || navigatesAnywhere || opaque)) return { hit: { reason: 'ancestor', path: ancestor }, dirs };
  return { hit: null, dirs };
}

function basename(word: string): string {
  return word.split('/').pop()!;
}

/**
 * Index of the word that names the command: past assignments, reserved words (`{`, `!`, `if`,
 * `time -p`, `function name`), `command`/`builtin` and wrapper programs with their options
 * (`env -i X=1`, `nice -n 5`, `timeout 5`). Option values that look like words (`sudo -u root`)
 * may be taken for the command: that only matters for builtins, which these wrappers cannot run.
 */
function commandStart(words: Word[]): number {
  let i = 0;
  while (i < words.length) {
    const text = words[i]!.text;
    if (ASSIGNMENT.test(text)) { i++; continue; }
    if (RESERVED_WORDS.has(text)) {
      i++;
      if (text === 'time') while (i < words.length && words[i]!.text.startsWith('-')) i++;
      continue;
    }
    if (text === 'function') { i += 2; continue; } // `function name { ... }`
    const name = basename(text);
    if (BUILTIN_PREFIXES.has(name) || name in COMMAND_WRAPPERS) {
      i++;
      while (i < words.length && (words[i]!.text.startsWith('-') || (name === 'env' && ASSIGNMENT.test(words[i]!.text)))) i++;
      i += COMMAND_WRAPPERS[name] ?? 0;
      continue;
    }
    return i;
  }
  return i;
}

/**
 * Follow `cd <args>` from every known directory. Bare `cd` is HOME; `cd -` and anything Craft
 * cannot resolve make the directory unknown. Every earlier directory stays possible: the `cd` may
 * have run in a subshell or a pipeline.
 */
function changeDirectory(args: string[], dirs: Directories, run: Run): void {
  const target = args[0];
  if (target === undefined || target === '') {
    addDirectory(dirs, run.home);
    return;
  }
  if (target === '-') {
    dirs.unknown = true;
    return;
  }
  const next: string[] = [];
  for (const candidate of expandWord(target, dirs, run)) {
    charge(run);
    if (candidate.unresolvable || candidate.opaque || !candidate.path || GLOB_CHARS.test(candidate.path)) {
      dirs.unknown = true;
      continue;
    }
    // `cd` is logical (`..` as text) by default and physical with -P: follow both.
    next.push(candidate.path);
    const physical = resolvePhysical(candidate.path, { cache: run.cache });
    if (physical.opaque) dirs.unknown = true;
    else next.push(physical.path);
  }
  for (const dir of next) addDirectory(dirs, dir);
}

function addDirectory(dirs: Directories, dir: string): void {
  if (dirs.known.includes(dir)) return;
  if (dirs.known.length >= MAX_DIRECTORIES) dirs.unknown = true;
  else dirs.known.push(dir);
}

interface Word {
  text: string;
  /** Came (at least partly) from a quoted string. */
  quoted: boolean;
}

/**
 * Simple commands of a shell command line, approximately: quotes removed (single-quoted and
 * escaped `$`/`~` kept literal), words split at unquoted whitespace, commands split at `;`, `&`,
 * `|`, newlines, parentheses and backquotes. Splitting more than the shell does only adds checks.
 */
function simpleCommands(command: string): Word[][] {
  const commands: Word[][] = [];
  let current: Word[] = [];
  let word = '';
  let inWord = false;
  let quoted = false;
  let quote: '"' | "'" | null = null;
  const flushWord = () => {
    if (inWord) current.push({ text: word, quoted });
    word = '';
    inWord = false;
    quoted = false;
  };
  const flushCommand = () => {
    flushWord();
    if (current.length) commands.push(current);
    current = [];
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else word += ch === '$' ? LITERAL_DOLLAR : ch === '~' ? LITERAL_TILDE : ch;
      continue;
    }
    if (ch === '\\' && i + 1 < command.length) {
      const next = command[++i]!;
      if (next !== '\n') {
        word += next === '$' ? LITERAL_DOLLAR : next === '~' ? LITERAL_TILDE : next;
        inWord = true;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else word += ch === '~' ? LITERAL_TILDE : ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inWord = true;
      quoted = true;
      continue;
    }
    if (/[;&|\n()`]/.test(ch)) {
      flushCommand();
      continue;
    }
    if (/\s/.test(ch) || ch === '<' || ch === '>') {
      flushWord();
      continue;
    }
    word += ch;
    inWord = true;
  }
  flushCommand();
  return commands;
}

interface Candidate {
  /** Absolute, possibly a glob; absent when the word was only an unknown variable. */
  path?: string;
  /** It used a variable (or `~user`) Craft could not resolve. */
  opaque: boolean;
  /** A relative path while the working directory is unknown: it could be anywhere. */
  unresolvable?: boolean;
}

/**
 * Expand `~`, `~+`, `$HOME`, `$PWD`, `$VAR`/`${VAR}` and `{a,b}`, then resolve against each
 * possible working directory.
 */
function expandWord(word: string, dirs: Directories, run: Run): Candidate[] {
  let opaque = false;
  let text = word.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (_, braced: string | undefined, bare: string | undefined) => {
    const name = braced ?? bare!;
    if (name === 'HOME') return run.home;
    // The shell's own directory, not the server's: relative to where the command is.
    if (name === 'PWD') return '.';
    const value = name === 'OLDPWD' ? undefined : run.env[name];
    if (value) return value;
    opaque = true;
    return '*';
  });
  // Other expansions (`$1`, `$@`, `${x:-y}`, `$(...)`) could be anything.
  if (text.includes('$')) {
    opaque = true;
    text = text.replace(/\$\{[^}]*\}|\$[^/]*/g, '*');
  }
  if (text === '~+' || text.startsWith('~+/')) text = `.${text.slice(2)}`; // ~+ is $PWD
  else if (text === '~-' || text.startsWith('~-/')) return [{ opaque: true, unresolvable: true }]; // $OLDPWD
  else if (text === '~' || text.startsWith('~/')) text = run.home + text.slice(1);
  else if (text.startsWith('~')) opaque = true; // `~user`: someone's home folder
  text = text.replaceAll(LITERAL_DOLLAR, '$').replaceAll(LITERAL_TILDE, '~');

  const out: Candidate[] = [];
  for (const expanded of expandBraces(text)) {
    // A word that was only an unknown variable could be any path: opaque, not itself a match.
    if (opaque && /^[*/]*$/.test(expanded)) {
      out.push({ opaque });
      continue;
    }
    // An unknown leading variable could be any absolute folder.
    if (opaque && expanded.startsWith('*')) {
      out.push({ path: `${sep}**${sep}${expanded}`, opaque });
      continue;
    }
    if (isAbsolute(expanded)) {
      out.push({ path: expanded, opaque });
      continue;
    }
    if (dirs.unknown) out.push({ opaque, unresolvable: true });
    for (const dir of dirs.known) out.push({ path: `${dir}${sep}${expanded}`, opaque });
  }
  return out;
}

/** `a{b,c}d` → `abd`, `acd` (nested and repeated groups; capped, the rest kept as globs). */
function expandBraces(text: string): string[] {
  if (!text.includes('{')) return [text];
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
  /** Per-process (`/proc/self/...`): cannot be judged. */
  opaque?: boolean;
  /** The protected path this is, is inside, or could expand into. */
  inside?: string;
  /** A protected path below this (or below something this could expand to). */
  ancestor?: string;
}

/** Compare one absolute path (unnormalized: `..` is resolved on disk) with the protected paths. */
/** Count one unit of work against the call's budget. */
function charge(run: Run): void {
  if (++run.candidates > run.maxCandidates) throw new OverBudget();
}

function classify(path: string, run: Run): Classification {
  const known = run.seen.get(path);
  if (known) return known;
  charge(run);
  const result = classifyUncached(path, run);
  run.seen.set(path, result);
  return result;
}

function classifyUncached(path: string, run: Run): Classification {
  const { fold } = run;
  if (!GLOB_CHARS.test(path)) {
    // As written (`..` as text) and as the kernel resolves it (`..` after symlinks), like
    // isProtectedReadPath; compared by prefix (both forms are normalized) to stay fast.
    const physical = resolvePhysical(path, { cache: run.cache });
    if (physical.opaque) return { opaque: true };
    const literal = resolve(path);
    const forms = literal === physical.path ? [fold(literal)] : [fold(literal), fold(physical.path)];
    let ancestor: string | undefined;
    for (let r = 0; r < run.foldedRoots.length; r++) {
      const root = run.foldedRoots[r]!;
      for (const form of forms) {
        if (form === root || form.startsWith(root.endsWith(sep) ? root : root + sep)) return { inside: literal };
        if (!ancestor && root.startsWith(form.endsWith(sep) ? form : form + sep)) ancestor = run.roots[r];
      }
    }
    return ancestor ? { ancestor } : {};
  }
  // A glob: resolve its literal leading folders on disk, then match segment by segment.
  const segments = path.split(sep);
  const firstGlob = segments.findIndex(segment => GLOB_CHARS.test(segment));
  const prefix = segments.slice(0, firstGlob).join(sep) || sep;
  const physicalPrefix = resolvePhysical(prefix, { cache: run.cache });
  if (physicalPrefix.opaque) return { opaque: true };
  const rest = segments.slice(firstGlob);
  const patterns = [...new Set([join(resolve(prefix), ...rest), join(physicalPrefix.path, ...rest)])]
    .map(pattern => fold(pattern).split(sep).filter(Boolean));
  let ancestor: string | undefined;
  for (let r = 0; r < run.rootSegments.length; r++) {
    for (const pattern of patterns) {
      const result = matchGlob(pattern, run.rootSegments[r]!);
      if (result === 'inside') return { inside: run.roots[r] };
      if (result === 'ancestor') ancestor ??= run.roots[r];
    }
  }
  return ancestor ? { ancestor } : {};
}

type GlobMatch = 'inside' | 'ancestor' | null;

/**
 * Could `pattern` (glob segments) match `target` or something inside it ('inside'), or only one of
 * its ancestors ('ancestor')? `[...]` classes count as any one character (over-matching).
 */
const GLOB_RESULTS: readonly GlobMatch[] = [null, 'inside', 'ancestor'];

export function matchGlob(pattern: readonly string[], target: readonly string[]): GlobMatch {
  // memo[i * width + j]: 0 = not computed, else 1 + index in GLOB_RESULTS.
  const width = target.length + 1;
  const memo = new Uint8Array((pattern.length + 1) * width);
  const best = (a: GlobMatch, b: GlobMatch): GlobMatch => (a === 'inside' || b === 'inside' ? 'inside' : a ?? b);
  const go = (i: number, j: number): GlobMatch => {
    const key = i * width + j;
    if (memo[key]) return GLOB_RESULTS[memo[key]! - 1]!;
    let result: GlobMatch;
    if (j === target.length) result = 'inside'; // all of target matched: the rest is inside it
    else if (i === pattern.length) result = 'ancestor'; // the pattern stops above target
    else if (pattern[i] === '**') result = best(go(i + 1, j), go(i, j + 1)); // zero or more segments
    else if (pattern[i] === '..' || pattern[i] === '.') result = null; // left to the literal prefix
    else result = segmentMatches(pattern[i]!, target[j]!) ? go(i + 1, j + 1) : null;
    memo[key] = GLOB_RESULTS.indexOf(result) + 1;
    return result;
  };
  return go(0, 0);
}

/** Compiled glob segments (bounded; shared across checks). */
const SEGMENT_REGEX = new Map<string, RegExp>();

function segmentMatches(pattern: string, segment: string): boolean {
  if (!GLOB_CHARS.test(pattern)) return pattern === segment;
  let compiled = SEGMENT_REGEX.get(pattern);
  if (!compiled) {
    if (SEGMENT_REGEX.size > 1000) SEGMENT_REGEX.clear();
    compiled = globSegmentRegex(pattern);
    SEGMENT_REGEX.set(pattern, compiled);
  }
  return compiled.test(segment);
}

function globSegmentRegex(pattern: string): RegExp {
  const regex = pattern
    .replace(/\[[^\]]*\]?/g, '\u0000')
    .replace(/[.+^${}()|\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.')
    .replace(/\u0000/g, '.');
  return new RegExp(`^${regex}$`, 's');
}
