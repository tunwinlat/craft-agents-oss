import { expect, test } from 'bun:test';
import { splitPosixWords, unwrapShellCommand } from './command-unwrap.ts';

test('unwraps <shell> -lc/-c scripts in single-quoted and double-quoted forms', () => {
  expect(unwrapShellCommand("/usr/bin/zsh -lc 'ls -la'")).toBe('ls -la');
  expect(unwrapShellCommand("/bin/bash -c 'git status && git diff'")).toBe('git status && git diff');
  expect(unwrapShellCommand("sh -lc 'find . -name \"*.log\" -delete'")).toBe('find . -name "*.log" -delete');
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
  expect(unwrapShellCommand("bash -lc 'python3 -c \"print(1)\"'")).toBe('python3 -c "print(1)"');
});

test('anything ambiguous or not a plain wrapper is returned unchanged', () => {
  const unchanged = [
    'git push origin main', // not a wrapper
    "zsh -l -c 'ls'", // flags split
    "fish -c 'ls'", // other shells
    "zsh -lc 'ls' extra", // extra argv
    "zsh -lc 'ls'; rm -rf x", // operator outside quotes
    "zsh -lc 'ls' > out",
    'zsh -lc "echo $HOME"', // expansion inside double quotes
    'zsh -lc "echo `id`"',
    "zsh -lc $'ls\\nrm x'", // ANSI-C quoting
    "zsh -lc 'unterminated",
    'zsh -lc ls*', // glob
    "zsh -lc 'ls' # comment",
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
