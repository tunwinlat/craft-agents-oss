import { userInfo } from 'node:os';
import { basename, dirname, isAbsolute } from 'node:path';

/**
 * Codex escalates a shell command as one shlex-joined string, normally `<login shell> -lc '<script>'`.
 * The login shell comes from the passwd entry (not $SHELL), so on many hosts it is zsh. Craft's Bash
 * validator rejects such wrappers outright, so Craft checks the script inside instead.
 *
 * Only unambiguous input is unwrapped; anything else is returned unchanged, so Explore rejects it
 * and Ask shows the full command in its prompt. Never use Codex's `commandActions` for this: they
 * are a best-effort display parse.
 */
export function unwrapShellCommand(command: string, options: { loginShell?: string | null } = {}): string {
  const argv = splitPosixWords(command);
  if (!argv || argv.length !== 3) return command;
  const [shell, flag, script] = argv as [string, string, string];
  const name = basename(shell);
  if (name !== 'bash' && name !== 'sh' && name !== 'zsh') return command;
  // Only a real system shell: an absolute path in a standard bin dir or the login shell's dir.
  // A relative `./zsh` or a shell elsewhere could be anything.
  const loginShell = options.loginShell === undefined ? currentLoginShell() : options.loginShell;
  const dirs = new Set(SHELL_DIRS);
  if (loginShell && isAbsolute(loginShell)) dirs.add(dirname(loginShell));
  if (!isAbsolute(shell) || !dirs.has(dirname(shell))) return command;
  if (flag !== '-c' && flag !== '-lc') return command;
  // zsh runs code from places a bash-based validator does not look: glob qualifiers `*(e:…:)`,
  // parameter flags `${(e)…}`, process substitution `=(…)`, and `$~var` / `$=var` / `$^var`.
  if (name === 'zsh' && /[(`]|\$\{|\$[~=^]/.test(script)) return command;
  return script;
}

const SHELL_DIRS = ['/bin', '/usr/bin', '/usr/local/bin'];

let cachedLoginShell: string | null | undefined;
/** The user's login shell from the passwd entry (what Codex uses), read once. */
function currentLoginShell(): string | null {
  if (cachedLoginShell === undefined) {
    try { cachedLoginShell = userInfo().shell; } catch { cachedLoginShell = null; }
  }
  return cachedLoginShell;
}

/** Characters allowed unquoted: anything else (globs, operators, $, `, ~, #, {…}) is refused. */
const PLAIN = /[A-Za-z0-9_@%+=:,./-]/;

/**
 * Strict POSIX word splitting for shlex-joined strings: unquoted plain characters, backslash
 * escapes, single quotes (literal), and double quotes with only \\ \" \$ \` escapes and no
 * expansions. Returns null for anything else, so callers never act on a guessed split.
 */
export function splitPosixWords(input: string): string[] | null {
  const words: string[] = [];
  let word = '';
  let inWord = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (ch === ' ' || ch === '\t') {
      if (inWord) words.push(word);
      word = '';
      inWord = false;
      continue;
    }
    inWord = true;
    if (ch === "'") {
      const end = input.indexOf("'", i + 1);
      if (end < 0) return null;
      word += input.slice(i + 1, end);
      i = end;
    } else if (ch === '"') {
      let closed = false;
      for (i++; i < input.length; i++) {
        const c = input[i]!;
        if (c === '"') { closed = true; break; }
        if (c === '$' || c === '`') return null;
        if (c === '\\') {
          const next = input[i + 1];
          if (next === undefined) return null;
          if (next === '\\' || next === '"' || next === '$' || next === '`') { word += next; i++; continue; }
          if (next === '\n') return null;
          word += c; // POSIX: other backslashes are literal inside double quotes
          continue;
        }
        word += c;
      }
      if (!closed) return null;
    } else if (ch === '\\') {
      const next = input[i + 1];
      if (next === undefined || next === '\n') return null;
      word += next;
      i++;
    } else if (PLAIN.test(ch)) {
      word += ch;
    } else {
      return null;
    }
  }
  if (inWord) words.push(word);
  return words;
}
