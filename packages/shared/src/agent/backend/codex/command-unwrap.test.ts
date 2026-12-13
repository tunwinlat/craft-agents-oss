import { expect, test } from 'bun:test';
import { splitPosixWords, unwrapShellCommand } from './command-unwrap.ts';

test('unwraps <shell> -lc/-c scripts in single-quoted and double-quoted forms', () => {
  expect(unwrapShellCommand("/usr/bin/zsh -lc 'ls -la'")).toBe('ls -la');
  expect(unwrapShellCommand("/bin/bash -c 'git status && git diff'")).toBe('git status && git diff');
  expect(unwrapShellCommand("/bin/sh -lc 'find . -name \"*.log\" -delete'")).toBe('find . -name "*.log" -delete');
  expect(unwrapShellCommand("/usr/local/bin/bash -c 'ls'")).toBe('ls');
  // Exactly as Codex 0.177.1 sends a script containing a single quote (observed by QA).
  expect(unwrapShellCommand(`/usr/bin/zsh -lc "echo \\"it's\\" && printf '%s\\\\n' 'a b'"`)).toBe(`echo "it's" && printf '%s\\n' 'a b'`);
  // shlex style '\'' and '"'"' escapes.
  expect(unwrapShellCommand(`/usr/bin/zsh -lc 'echo '\\''hi'\\'''`)).toBe("echo 'hi'");
  expect(unwrapShellCommand(`/usr/bin/zsh -lc 'echo '"'"'hi'"'"''`)).toBe("echo 'hi'");
});

test('zsh scripts that can run hidden code stay wrapped; bash allows parentheses', () => {
  for (const script of ['ls *(e:"rm -rf x":)', 'echo ${(e)x}', 'cat =(id)', 'echo $~x', 'echo $=x', 'echo $^x', 'echo `id`', 'echo $(id)']) {
    const wrapped = `/usr/bin/zsh -lc '${script}'`;
    expect(unwrapShellCommand(wrapped)).toBe(wrapped);
  }
  expect(unwrapShellCommand("/bin/bash -lc 'python3 -c \"print(1)\"'")).toBe('python3 -c "print(1)"');
});

test('anything ambiguous or not a plain wrapper is returned unchanged', () => {
  const unchanged = [
    'git push origin main', // not a wrapper
    "/usr/bin/zsh -l -c 'ls'", // flags split
    "/usr/bin/fish -c 'ls'", // other shells
    "/usr/bin/zsh -lc 'ls' extra", // extra argv
    "/usr/bin/zsh -lc 'ls'; rm -rf x", // operator outside quotes
    "/usr/bin/zsh -lc 'ls' > out",
    '/usr/bin/zsh -lc "echo $HOME"', // expansion inside double quotes
    '/usr/bin/zsh -lc "echo `id`"',
    "/usr/bin/zsh -lc $'ls\\nrm x'", // ANSI-C quoting
    "/usr/bin/zsh -lc 'unterminated",
    '/usr/bin/zsh -lc ls*', // glob
    "/usr/bin/zsh -lc 'ls' # comment",
    '',
  ];
  for (const command of unchanged) expect(unwrapShellCommand(command)).toBe(command);
});

test('strict splitter: quotes, escapes, refusals', () => {
  expect(splitPosixWords(`a  'b c' "d \\" \\\\ \\$ e" f\\ g`)).toEqual(['a', 'b c', 'd " \\ $ e', 'f g']);
  expect(splitPosixWords(`"a\\nb"`)).toEqual(['a\\nb']); // other backslashes stay literal in double quotes
  expect(splitPosixWords(`''`)).toEqual(['']);
  for (const bad of ['a|b', 'a;b', 'a&b', '$x', '~/x', '{a,b}', 'a*', '"a', "'a", 'a\\']) expect(splitPosixWords(bad)).toBeNull();
});

test('only an absolute shell in a system bin dir or the login shell\'s dir is unwrapped', () => {
  const opts = { loginShell: '/opt/homebrew/bin/zsh' };
  expect(unwrapShellCommand("/opt/homebrew/bin/zsh -lc 'ls'", opts)).toBe('ls');
  expect(unwrapShellCommand("/usr/bin/zsh -lc 'ls'", opts)).toBe('ls');
  for (const command of [
    "zsh -lc 'ls'", // bare name
    "./zsh -lc 'ls'", // relative
    "bin/bash -c 'ls'",
    "/tmp/zsh -lc 'ls'", // a "zsh" somewhere else
    "/home/u/project/node_modules/.bin/bash -c 'ls'",
    "/usr/bin/../../tmp/zsh -lc 'ls'", // dirname is not a system dir
  ]) expect(unwrapShellCommand(command, opts)).toBe(command);
  // Without a readable login shell only the system dirs count.
  expect(unwrapShellCommand("/opt/homebrew/bin/zsh -lc 'ls'", { loginShell: null })).toBe("/opt/homebrew/bin/zsh -lc 'ls'");
});
