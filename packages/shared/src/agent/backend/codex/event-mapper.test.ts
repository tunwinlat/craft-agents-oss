import { expect, test } from 'bun:test';
import { CodexTurnEventMapper, diffToEdits, displayCommand, fileChangeCards } from './event-mapper.ts';
import { buildCodexEnv, toNativeCodexModel } from './session-client.ts';

const T = '01a263b5-a144-7103-af44-1830a1c1b3e8';
const TURN = 'turn-1';

test('unwraps Codex shell wrappers for display', () => {
  expect(displayCommand({ command: "/usr/bin/zsh -lc 'printf hi > note.txt'", commandActions: [{ type: 'unknown', command: 'printf hi > note.txt' }] }))
    .toBe('printf hi > note.txt');
  expect(displayCommand({ command: "/bin/bash -lc 'echo '\\''x'\\'''", commandActions: [] })).toBe("echo 'x'");
  expect(displayCommand({ command: 'git status', commandActions: [{}, {}] })).toBe('git status');
});

test('splits unified diffs into edit blocks and maps file changes to Craft cards', () => {
  const diff = '--- a/x.ts\n+++ b/x.ts\n@@ -1,3 +1,3 @@\n keep\n-old\n+new\n@@ -10 +10 @@\n-a\n+b\n\\ No newline at end of file';
  expect(diffToEdits(diff)).toEqual([{ oldText: 'keep\nold', newText: 'keep\nnew' }, { oldText: 'a', newText: 'b' }]);
  const cards = fileChangeCards({ id: 'fc', changes: [
    { path: '/w/new.txt', kind: { type: 'add' }, diff: 'hello\n' },
    { path: '/w/x.ts', kind: { type: 'update', move_path: null }, diff },
    { path: '/w/gone.txt', kind: { type: 'delete' }, diff: '' },
  ] });
  expect(cards.map(c => [c.toolUseId, c.toolName, c.displayName])).toEqual([
    ['fc#0', 'Write', 'Write File'], ['fc#1', 'Edit', 'Edit File'], ['fc#2', 'Write', 'Delete File'],
  ]);
  expect(cards[1]!.input).toMatchObject({ file_path: '/w/x.ts', old_string: 'keep\nold', new_string: 'keep\nnew' });
});

test('maps a turn: commentary is intermediate, failures and declines are errors, open tools close', () => {
  const mapper = new CodexTurnEventMapper(T, TURN);
  const n = (method: string, params: Record<string, unknown>) => mapper.map(method, { threadId: T, turnId: TURN, ...params });
  n('item/started', { item: { type: 'agentMessage', id: 'c', phase: 'commentary', text: '' } });
  expect(n('item/agentMessage/delta', { itemId: 'c', delta: 'x' })).toEqual([]);
  expect(n('item/completed', { item: { type: 'agentMessage', id: 'c', phase: 'commentary', text: 'Looking…' } }))
    .toEqual([{ type: 'text_complete', text: 'Looking…', isIntermediate: true, turnId: TURN }]);
  n('item/started', { item: { type: 'commandExecution', id: 'k', command: 'false' } });
  expect(n('item/completed', { item: { type: 'commandExecution', id: 'k', status: 'completed', exitCode: 1, aggregatedOutput: 'boom' } }))
    .toEqual([{ type: 'tool_result', toolUseId: 'k', toolName: 'Bash', result: 'boom\n\nExit code: 1', isError: true, turnId: TURN }]);
  n('item/started', { item: { type: 'fileChange', id: 'f', changes: [{ path: '/a', kind: { type: 'add' }, diff: 'x' }] } });
  expect(n('item/completed', { item: { type: 'fileChange', id: 'f', status: 'declined', changes: [{ path: '/a', kind: { type: 'add' }, diff: 'x' }] } }))
    .toMatchObject([{ toolUseId: 'f', isError: true, result: 'Change was declined.' }]);
  n('item/started', { item: { type: 'webSearch', id: 'w', query: 'q' } });
  expect(mapper.closeOpenTools('Interrupted.')).toMatchObject([{ toolUseId: 'w', isError: true }]);
  // Events for another turn are ignored.
  expect(mapper.map('item/completed', { threadId: T, turnId: 'other', item: { type: 'agentMessage', id: 'z', text: 'no' } })).toEqual([]);
  mapper.map('turn/completed', { threadId: T, turn: { id: TURN, status: 'failed', error: { message: 'usage limit reached' } } });
  expect(mapper.outcome).toEqual({ status: 'failed', message: 'usage limit reached' });
});

test('model list entries become selectable Craft models; hidden ones are dropped', () => {
  expect(toNativeCodexModel({
    id: 'gpt-6.2-sol', model: 'gpt-6.2-sol', displayName: 'GPT-6.2-Sol', hidden: false, isDefault: true,
    defaultReasoningEffort: 'low', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'max' }],
    inputModalities: ['text', 'image'], description: 'Frontier',
  }, { 'gpt-6.2-sol': 500_000 })).toEqual({
    isDefault: true, defaultEffort: 'low', efforts: ['low', 'max'],
    definition: {
      id: 'codex/gpt-6.2-sol', name: 'GPT-6.2-Sol', shortName: 'GPT-6.2-Sol', description: 'Frontier', provider: 'codex',
      contextWindow: 500_000, supportsThinking: true, supportsImages: true,
    },
  });
  expect(toNativeCodexModel({ model: 'secret', hidden: true })).toBeUndefined();
});

test('Codex gets user/locale/proxy variables but never Craft server secrets', () => {
  const env = buildCodexEnv(
    { executable: '/x/codex', profileDir: '/p', pathDirs: ['/x'], disabledFeatures: [] },
    { HOME: '/home/u', USER: 'u', LANG: 'C.UTF-8', PATH: '/usr/bin', HTTPS_PROXY: 'http://p', CRAFT_SERVER_TOKEN: 't', OPENAI_API_KEY: 'k', ANTHROPIC_API_KEY: 'a' },
  );
  expect(env).toEqual({ HOME: '/home/u', USER: 'u', LANG: 'C.UTF-8', HTTPS_PROXY: 'http://p', CODEX_HOME: '/p', PATH: '/x:/usr/bin' });
});
