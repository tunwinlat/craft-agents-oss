import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanupModeState } from '../mode-manager.ts';
import { codexEffort, codexPolicy, NativeCodexAgent, setNativeCodexHost } from '../native-codex-agent.ts';
import { collectEvents, createMockBackendConfig, createMockSession, createMockWorkspace } from './test-utils.ts';

const THREAD = '01a263b5-a144-7103-af44-1830a1c1b3e8';
const TURN = '01a263b5-a162-7e83-8f01-c164de4d9811';
const SESSION = 'native-codex-agent-test';

let dir: string;
let profile: string;

// A minimal stand-in for `codex app-server`: logs every client message to $CODEX_HOME/log.jsonl.
const FAKE_SERVER = String.raw`
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const log = value => appendFileSync(process.env.CODEX_HOME + '/log.jsonl', JSON.stringify(value) + '\n');
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
const THREAD = '${THREAD}', TURN = '${TURN}';
let pendingTool;
log({ argv: process.argv.slice(2), env: Object.keys(process.env).sort() });
createInterface({ input: process.stdin }).on('line', line => {
  const msg = JSON.parse(line);
  log(msg);
  const { id, method } = msg;
  if (method === 'initialize') return send({ id, result: {} });
  if (method === 'thread/start' || method === 'thread/resume') return send({ id, result: { thread: { id: THREAD } } });
  if (id === 'tool-1') {
    // Craft answered our dynamic tool call: finish the turn.
    const n = (m, p) => send({ method: m, params: { threadId: THREAD, turnId: TURN, ...p } });
    n('item/completed', { item: { type: 'dynamicToolCall', id: 'dyn-1', tool: 'craft_call_tool', arguments: { tool: 'mcp__nope__thing', arguments: {} }, contentItems: msg.result.contentItems, success: msg.result.success } });
    n('item/started', { item: { type: 'agentMessage', id: 'msg-1', phase: 'final_answer', text: '' } });
    n('item/agentMessage/delta', { itemId: 'msg-1', delta: 'Hel' });
    n('item/agentMessage/delta', { itemId: 'msg-1', delta: 'lo' });
    n('item/completed', { item: { type: 'agentMessage', id: 'msg-1', phase: 'final_answer', text: 'Hello' } });
    send({ method: 'thread/tokenUsage/updated', params: { threadId: THREAD, turnId: TURN, tokenUsage: {
      total: { inputTokens: 1200, outputTokens: 30, cachedInputTokens: 1000 },
      last: { inputTokens: 1200, outputTokens: 30, cachedInputTokens: 1000 }, modelContextWindow: 500000 } } });
    return send({ method: 'turn/completed', params: { threadId: THREAD, turn: { id: TURN, status: 'completed' } } });
  }
  if (method === 'turn/start') {
    send({ id, result: { turn: { id: TURN, status: 'inProgress' } } });
    const n = (m, p) => send({ method: m, params: { threadId: THREAD, turnId: TURN, ...p } });
    send({ method: 'turn/started', params: { threadId: THREAD, turn: { id: TURN, status: 'inProgress' } } });
    n('item/started', { item: { type: 'commandExecution', id: 'cmd-1', command: "/usr/bin/zsh -lc 'ls -la'", commandActions: [{ type: 'listFiles', command: 'ls -la' }] } });
    n('item/commandExecution/outputDelta', { itemId: 'cmd-1', delta: 'file.txt\n' });
    n('item/completed', { item: { type: 'commandExecution', id: 'cmd-1', command: "/usr/bin/zsh -lc 'ls -la'", status: 'completed', exitCode: 0, aggregatedOutput: null } });
    n('item/started', { item: { type: 'dynamicToolCall', id: 'dyn-1', tool: 'craft_call_tool', arguments: { tool: 'mcp__nope__thing', arguments: {} } } });
    return send({ id: 'tool-1', method: 'item/tool/call', params: { threadId: THREAD, turnId: TURN, callId: 'dyn-1', tool: 'craft_call_tool', arguments: { tool: 'mcp__nope__thing', arguments: {} } } });
  }
  if (id !== undefined && method) send({ id, result: {} });
});
`;

function messages(): Array<Record<string, any>> {
  return readFileSync(join(profile, 'log.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
}

function agentFor(overrides: Record<string, unknown> = {}) {
  const workspace = createMockWorkspace({ rootPath: join(dir, 'workspace') });
  const workingDirectory = join(dir, 'project');
  return new NativeCodexAgent(createMockBackendConfig({
    provider: 'codex', model: 'codex/gpt-6.2-sol', thinkingLevel: 'high', workspace,
    session: createMockSession({ id: SESSION, workspaceRootPath: workspace.rootPath, workingDirectory }),
    ...overrides,
  }));
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'craft-codex-agent-'));
  profile = join(dir, 'profile');
  mkdirSync(profile);
  mkdirSync(join(dir, 'project'));
  mkdirSync(join(dir, 'workspace', 'sessions', SESSION), { recursive: true });
  const executable = join(dir, 'codex');
  writeFileSync(executable, `#!${process.execPath}\n${FAKE_SERVER}`, { mode: 0o700 });
  setNativeCodexHost({ executable, profileDir: profile, pathDirs: [dir], disabledFeatures: ['plugins'] });
});

afterEach(() => {
  setNativeCodexHost(undefined);
  cleanupModeState(SESSION);
  rmSync(dir, { recursive: true, force: true });
});

test('maps Craft modes to Codex sandboxes, with yolo for Execute', () => {
  const roots = { plans: '/p', data: '/d' };
  expect(codexPolicy('safe', roots)).toEqual({ sandbox: 'read-only', sandboxPolicy: { type: 'readOnly', networkAccess: false }, approvalPolicy: 'on-request' });
  expect(codexPolicy('ask', roots).sandboxPolicy).toEqual({ type: 'workspaceWrite', writableRoots: ['/p', '/d'], networkAccess: false });
  expect(codexPolicy('guarded', roots).approvalPolicy).toBe('on-request');
  expect(codexPolicy('allow-all', roots)).toEqual({ sandbox: 'danger-full-access', sandboxPolicy: { type: 'dangerFullAccess' }, approvalPolicy: 'never' });
  expect(['off', 'low', 'medium', 'high', 'xhigh', 'max'].map(level => codexEffort(level as never)))
    .toEqual(['low', 'low', 'medium', 'high', 'xhigh', 'max']);
});

test('runs a full turn: tools, streamed text, Craft tool calls, usage, and thread persistence', async () => {
  const persisted: string[] = [];
  const agent = agentFor({ onSdkSessionIdUpdate: (id: string) => persisted.push(id) });
  agent.setPermissionMode('allow-all');
  try {
    const events = await collectEvents(agent.chat('list the files'));
    const types = events.map(e => e.type);
    expect(types).toContain('text_delta');
    expect(events.find(e => e.type === 'tool_start' && e.toolName === 'Bash')).toMatchObject({ input: { command: 'ls -la' }, turnId: TURN });
    expect(events.find(e => e.type === 'tool_result' && e.toolUseId === 'cmd-1')).toMatchObject({ result: 'file.txt\n', isError: false });
    // Unknown source tool → Craft replies with an error and Codex sees it.
    expect(events.find(e => e.type === 'tool_result' && e.toolUseId === 'dyn-1')).toMatchObject({ toolName: 'mcp__nope__thing', isError: true });
    expect(events.find(e => e.type === 'text_complete')).toMatchObject({ text: 'Hello', turnId: TURN });
    expect(events.at(-1)).toMatchObject({ type: 'complete', usage: { inputTokens: 1200, outputTokens: 30, cacheReadTokens: 1000, contextWindow: 500000 } });
    expect(persisted).toEqual([`codex:${THREAD}`]);
    expect(agent.getSessionId()).toBe(`codex:${THREAD}`);

    const log = messages();
    expect(log[0]!.argv).toEqual(['app-server', '--disable', 'plugins', '--listen', 'stdio://']);
    // Craft's own server secrets are not inherited by Codex.
    expect(log[0]!.env).not.toContain('CRAFT_SERVER_TOKEN');
    const start = log.find(m => m.method === 'thread/start')!.params;
    expect(start).toMatchObject({ cwd: join(dir, 'project'), sandbox: 'danger-full-access', approvalPolicy: 'never', model: 'gpt-6.2-sol', ephemeral: false });
    expect(start.dynamicTools.map((t: { name: string }) => t.name)).toContain('craft_call_tool');
    expect(start.dynamicTools.map((t: { name: string }) => t.name)).toContain('craft__session__SubmitPlan');
    expect(start.developerInstructions).toContain('<codex_runtime>');
    const turn = log.find(m => m.method === 'turn/start')!.params;
    expect(turn).toMatchObject({ threadId: THREAD, effort: 'high', model: 'gpt-6.2-sol', sandboxPolicy: { type: 'dangerFullAccess' }, approvalPolicy: 'never' });
    expect(turn.input[0].text).toContain('list the files');
    const toolReply = log.find(m => m.id === 'tool-1')!;
    expect(toolReply.result.success).toBe(false);
  } finally {
    agent.destroy();
  }
});

test('resumes the saved thread with the session mode, model, and thinking level', async () => {
  const agent = agentFor({
    session: createMockSession({
      id: SESSION, workspaceRootPath: join(dir, 'workspace'), workingDirectory: join(dir, 'project'), sdkSessionId: `codex:${THREAD}`,
    }),
  });
  agent.setPermissionMode('safe');
  agent.setModel('codex/auto');
  agent.setThinkingLevel('off');
  try {
    await collectEvents(agent.chat('again'));
    const log = messages();
    expect(log.some(m => m.method === 'thread/start')).toBe(false);
    expect(log.find(m => m.method === 'thread/resume')!.params).toMatchObject({ threadId: THREAD, sandbox: 'read-only' });
    const turn = log.find(m => m.method === 'turn/start')!.params;
    expect(turn.model).toBeUndefined(); // account default
    expect(turn.effort).toBe('low');
    expect(turn.sandboxPolicy).toEqual({ type: 'readOnly', networkAccess: false });
    expect(turn.approvalPolicy).toBe('on-request');
  } finally {
    agent.destroy();
  }
});

test('reports a missing host configuration without starting anything', async () => {
  setNativeCodexHost(undefined);
  const agent = agentFor();
  try {
    const events = await collectEvents(agent.chat('hi'));
    expect(events).toEqual([{ type: 'error', message: 'Native Codex runtime is not configured on this host.' }, { type: 'complete' }]);
  } finally {
    agent.destroy();
  }
});
