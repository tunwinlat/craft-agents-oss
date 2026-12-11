import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanupModeState } from '../mode-manager.ts';
import { codexEffort, codexPolicy, NativeCodexAgent, setNativeCodexHost } from '../native-codex-agent.ts';
import { hasMediaModels } from '../../media/service.ts';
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
  if (method === 'turn/steer') {
    send({ id, result: { turnId: TURN } });
    const n = (m, p) => send({ method: m, params: { threadId: THREAD, turnId: TURN, ...p } });
    const text = msg.params.input[0].text;
    n('item/started', { item: { type: 'agentMessage', id: 'msg-s', phase: 'final_answer', text: '' } });
    n('item/completed', { item: { type: 'agentMessage', id: 'msg-s', phase: 'final_answer', text: 'steered: ' + text } });
    return send({ method: 'turn/completed', params: { threadId: THREAD, turn: { id: TURN, status: 'completed' } } });
  }
  if (method === 'turn/start' && msg.params.input[0].text.includes('WAIT_FOR_STEER')) {
    send({ id, result: { turn: { id: TURN, status: 'inProgress' } } });
    return send({ method: 'turn/started', params: { threadId: THREAD, turn: { id: TURN, status: 'inProgress' } } });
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
  // Network (web search, fetch, installs) is on in Explore and Ask too.
  expect(codexPolicy('safe', roots)).toEqual({ sandbox: 'read-only', sandboxPolicy: { type: 'readOnly', networkAccess: true }, approvalPolicy: 'on-request' });
  expect(codexPolicy('ask', roots).sandboxPolicy).toEqual({ type: 'workspaceWrite', writableRoots: ['/p', '/d'], networkAccess: true });
  expect(codexPolicy('guarded', roots).approvalPolicy).toBe('on-request');
  expect(codexPolicy('allow-all', roots)).toEqual({ sandbox: 'danger-full-access', sandboxPolicy: { type: 'dangerFullAccess' }, approvalPolicy: 'on-request' });
  expect(['off', 'low', 'medium', 'high', 'xhigh', 'max'].map(level => codexEffort(level as never)))
    .toEqual(['low', 'low', 'medium', 'high', 'xhigh', 'max']);
  // Ultra passes through where supported and clamps down where it is not.
  expect(codexEffort('ultra', ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'])).toBe('ultra');
  expect(codexEffort('ultra', ['low', 'medium', 'high', 'xhigh', 'max'])).toBe('max');
  expect(codexEffort('ultra')).toBe('ultra');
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
    // Codex's built-in image generation is off when Craft media models are configured.
    const disabled = hasMediaModels() ? ['--disable', 'image_generation'] : [];
    expect(log[0]!.argv).toEqual(['app-server', '--disable', 'plugins', ...disabled, '--listen', 'stdio://']);
    // Craft's own server secrets are not inherited by Codex.
    expect(log[0]!.env).not.toContain('CRAFT_SERVER_TOKEN');
    const start = log.find(m => m.method === 'thread/start')!.params;
    expect(start).toMatchObject({ cwd: join(dir, 'project'), sandbox: 'danger-full-access', approvalPolicy: 'on-request', model: 'gpt-6.2-sol', ephemeral: false });
    expect(start.dynamicTools).toBeUndefined();
    expect(start.config.web_search).toBe('live');
    const craft = start.config.mcp_servers.craft;
    expect(craft.args[0]).toEndWith('mcp-bridge.mjs');
    expect(start.developerInstructions).toContain('<codex_runtime>');

    // The craft MCP server (what Codex connects to through the bridge) lists and runs Craft tools.
    const socket = connect(craft.args[1]);
    const replies: Array<Record<string, any>> = [];
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      for (let end; (end = buffer.indexOf('\n')) >= 0; buffer = buffer.slice(end + 1)) replies.push(JSON.parse(buffer.slice(0, end)));
    });
    const rpc = (id: number, method: string, params: object = {}) => socket.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    rpc(1, 'initialize', { protocolVersion: '2025-06-18' });
    rpc(2, 'tools/list');
    rpc(3, 'tools/call', { name: 'nope__thing', arguments: {} });
    for (let i = 0; i < 100 && replies.length < 3; i++) await new Promise(r => setTimeout(r, 10));
    socket.destroy();
    expect(replies.find(r => r.id === 1)!.result.capabilities.tools.listChanged).toBe(true);
    expect(replies.find(r => r.id === 2)!.result.tools.map((t: { name: string }) => t.name)).toContain('session__SubmitPlan');
    expect(replies.find(r => r.id === 3)!.result).toMatchObject({ isError: true });
    const turn = log.find(m => m.method === 'turn/start')!.params;
    expect(turn).toMatchObject({ threadId: THREAD, effort: 'high', model: 'gpt-6.2-sol', sandboxPolicy: { type: 'dangerFullAccess' }, approvalPolicy: 'on-request' });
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
    expect(turn.sandboxPolicy).toEqual({ type: 'readOnly', networkAccess: true });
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

test('steers a running turn with a mid-turn message', async () => {
  const agent = agentFor();
  agent.setPermissionMode('allow-all');
  try {
    expect(agent.canSteerNow()).toBe(false);
    const events: Array<Record<string, any>> = [];
    const run = (async () => { for await (const e of agent.chat('WAIT_FOR_STEER')) events.push(e as never); })();
    for (let i = 0; i < 200 && !agent.canSteerNow(); i++) await new Promise(r => setTimeout(r, 10));
    expect(agent.canSteerNow()).toBe(true);
    expect(agent.redirect('also do X', { messageId: 'm1' })).toBe(true);
    await run;
    expect(messages().find(m => m.method === 'turn/steer')!.params).toMatchObject({
      threadId: THREAD, expectedTurnId: TURN, input: [{ type: 'text', text: 'also do X' }],
    });
    expect(events.find(e => e.type === 'text_complete')).toMatchObject({ text: 'steered: also do X' });
    expect(agent.takePendingSteers()).toEqual([]);
  } finally {
    agent.destroy();
  }
});

test('Codex approval requests for rm follow the session mode (Execute approves, Ask prompts, Explore blocks)', async () => {
  const agent = agentFor();
  const ask = (command: string) => (agent as unknown as { handleServerRequest(m: string, p: unknown): Promise<{ decision: string }> })
    .handleServerRequest('item/commandExecution/requestApproval', { command, itemId: 'i', threadId: THREAD, turnId: TURN, startedAtMs: 1 });
  const prompts: string[] = [];
  agent.onPermissionRequest = req => { prompts.push(req.toolName); setTimeout(() => agent.respondToPermission(req.requestId, false), 0); };
  try {
    agent.setPermissionMode('allow-all');
    expect(await ask("/usr/bin/zsh -lc 'rm -rf /tmp/some-dir'")).toEqual({ decision: 'accept' });
    expect(prompts).toEqual([]); // yolo: no prompt
    agent.setPermissionMode('ask');
    expect(await ask("/usr/bin/zsh -lc 'rm -rf /tmp/some-dir'")).toEqual({ decision: 'decline' });
    expect(prompts).toEqual(['Bash']); // asked the user, who declined
    agent.setPermissionMode('safe');
    expect(await ask("/usr/bin/zsh -lc 'rm -rf /tmp/some-dir'")).toEqual({ decision: 'decline' });
  } finally {
    agent.destroy();
  }
});

test('media tools: Explore blocks, Ask prompts once per tool, Execute runs (shared permission pipeline)', async () => {
  const agent = agentFor();
  const authorize = (tool: string) => (agent as unknown as { authorize(t: string, i: Record<string, unknown>, o: { escalation: boolean }): Promise<{ ok: boolean; reason?: string }> })
    .authorize(`mcp__session__${tool}`, { prompt: 'a fox in neon rain', model: 'z-image-turbo' }, { escalation: false });
  const prompts: Array<{ toolName: string; description: string }> = [];
  let answer = false;
  agent.onPermissionRequest = req => { prompts.push({ toolName: req.toolName, description: req.description }); setTimeout(() => agent.respondToPermission(req.requestId, answer), 0); };
  try {
    agent.setPermissionMode('safe');
    expect((await authorize('generate_image')).ok).toBe(false);
    expect((await authorize('list_media_models')).ok).toBe(true); // read-only listing is fine in Explore
    expect(prompts).toEqual([]);

    agent.setPermissionMode('ask');
    expect((await authorize('generate_image')).ok).toBe(false); // user declined
    expect(prompts.at(-1)).toEqual({ toolName: 'mcp__session__generate_image', description: 'Generate an image with z-image-turbo: a fox in neon rain' });
    answer = true;
    expect((await authorize('generate_video')).ok).toBe(true);
    expect(prompts.at(-1)?.toolName).toBe('mcp__session__generate_video');

    agent.setPermissionMode('allow-all');
    const before = prompts.length;
    expect((await authorize('edit_image')).ok).toBe(true);
    expect(prompts.length).toBe(before); // Execute: no prompt
  } finally {
    agent.destroy();
  }
});
