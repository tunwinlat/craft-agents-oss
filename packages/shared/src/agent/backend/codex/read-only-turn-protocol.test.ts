import { describe, expect, test } from 'bun:test';
import {
  createAttestedSignedTurn, openReadOnlyThread, PILOT_DISABLED_FEATURES, type CodexReadOnlyTurnEvent,
} from './read-only-turn-protocol';

const root = '00000000-0000-7000-8000-000000000001';
const child = '00000000-0000-7000-8000-000000000002';
const other = '00000000-0000-7000-8000-000000000003';
const turn = { id: 'root-turn', rootTurnId: 'root-turn', status: 'inProgress' };
const cwd = '/fixture';

class FixtureServer {
  config = { config: {
    sandbox_mode: 'read-only', approval_policy: 'never', web_search: 'disabled',
    openai_base_url: 'http://127.0.0.1:1/v1', allow_login_shell: false, analytics: { enabled: false },
    mcp_servers: {}, agents: { enabled: true, max_concurrent_threads_per_session: 2, max_depth: 1 },
    features: Object.fromEntries(PILOT_DISABLED_FEATURES.map(key => [key, false])),
  } };
  thread = {
    thread: { id: root, cwd, parentThreadId: null, attachedToThreadId: null, ephemeral: false,
      canAcceptDirectInput: true, status: { type: 'idle' },
      environments: [{ environmentId: 'local', cwd, runtimeWorkspaceRoots: [cwd] }] },
    cwd, runtimeWorkspaceRoots: [cwd], instructionSources: [] as string[], approvalPolicy: 'never',
    sandbox: { type: 'readOnly', networkAccess: false },
  };
  inventory: { data: object[]; nextCursor: string | null } = { data: [], nextCursor: null };
  initialTurn: () => Promise<unknown> = async () => ({ turn });
  stop: () => Promise<unknown> = async () => ({});
  requests: Array<{ method: string; params?: object }> = [];
  closeCount = 0;
  listener?: (method: string, params: unknown) => void;

  async request(method: string, params?: object): Promise<unknown> {
    this.requests.push({ method, params });
    switch (method) {
      case 'config/read': return this.config;
      case 'thread/start':
      case 'thread/resume': return this.thread;
      case 'mcpServerStatus/list': return this.inventory;
      case 'turn/start': return this.initialTurn();
      case 'turn/interrupt': return this.stop();
      default: throw new Error('Unexpected method');
    }
  }

  onNotification(listener: (method: string, params: unknown) => void): () => void {
    this.listener = listener;
    return () => { this.listener = undefined; };
  }

  close(): void { this.closeCount++; }

  notify(method: string, params: object = {}, threadId = root, turnId = turn.id): void {
    this.listener?.(method, { threadId, turnId, ...params });
  }

  started(): void { this.notify('turn/started', { turn }); }

  done(status = 'completed'): void {
    this.notify('turn/completed', { turn: { ...turn, status, error: { message: 'synthetic private diagnostic' } } });
  }
}

function finalItem(server: FixtureServer, method: 'item/started' | 'item/completed' = 'item/started'): void {
  server.notify(method, { item: { id: 'answer', type: 'agentMessage', phase: 'final_answer', text: 'Root answer' } });
}

function spawnChild(server: FixtureServer): void {
  server.notify('item/completed', { item: {
    type: 'collabAgentToolCall', tool: 'spawnAgent', senderThreadId: root,
    receiverThreadIds: [child], model: 'private model metadata', prompt: 'private prompt', agentsStates: {},
  } });
}

describe('read-only Codex turn protocol', () => {
  test('signed turn reasserts the named permissions and fixture roots without a broader sandbox override', async () => {
    const server = new FixtureServer();
    const handle = createAttestedSignedTurn(server, root, 'craft_fixture');
    const result = handle.run('Read the synthetic fixture', () => {});
    expect(server.requests).toEqual([{ method: 'turn/start', params: {
      threadId: root, cwd, runtimeWorkspaceRoots: [cwd], permissions: 'craft_fixture', approvalPolicy: 'never',
      input: [{ type: 'text', text: 'Read the synthetic fixture', text_elements: [] }],
    } }]);
    server.started();
    server.done();
    expect(await result).toEqual({ status: 'completed' });
    expect(server.closeCount).toBe(1);
  });

  test('starts a durable root with fixed permissions; resume does not load history or fall back', async () => {
    const server = new FixtureServer();
    const started = await openReadOnlyThread(server);
    expect(started.threadId).toBe(root);
    expect(server.requests).toEqual([
      { method: 'config/read', params: { cwd } },
      { method: 'thread/start', params: { cwd, approvalPolicy: 'never', sandbox: 'read-only', ephemeral: false } },
      { method: 'mcpServerStatus/list', params: { threadId: root, detail: 'toolsAndAuthOnly' } },
    ]);
    started.close();
    const second = new FixtureServer();
    const resumed = await openReadOnlyThread(second, root);
    expect(second.requests[1]).toEqual({ method: 'thread/resume', params: {
      cwd, threadId: root, approvalPolicy: 'never', sandbox: 'read-only', excludeTurns: true,
    } });
    resumed.close();
    const mismatch = new FixtureServer();
    await expect(openReadOnlyThread(mismatch, other)).rejects.toThrow('required offline read-only policy');
    expect(mismatch.requests.map(request => request.method)).toEqual(['config/read', 'thread/resume']);
    expect(mismatch.closeCount).toBe(1);
  });

  test.each([
    ['network', (server: FixtureServer) => { server.thread.sandbox.networkAccess = true; }],
    ['sandbox', (server: FixtureServer) => { server.thread.sandbox.type = 'workspaceWrite'; }],
    ['approvals', (server: FixtureServer) => { server.thread.approvalPolicy = 'on-request'; }],
    ['background turn', (server: FixtureServer) => { server.thread.thread.status.type = 'active'; }],
    ['instruction sources', (server: FixtureServer) => { server.thread.instructionSources = ['/outside']; }],
    ['wrong root', (server: FixtureServer) => { server.thread.runtimeWorkspaceRoots = ['/outside']; }],
    ['MCP servers', (server: FixtureServer) => { server.inventory.data = [{ name: 'unexpected' }]; }],
    ['MCP cursor', (server: FixtureServer) => { server.inventory.nextCursor = 'unread'; }],
    ['web search', (server: FixtureServer) => { server.config.config.web_search = 'live'; }],
    ['missing feature', (server: FixtureServer) => { delete server.config.config.features.apps; }],
  ] as const)('rejects unsafe or unverifiable %s before accepting a turn', async (_name, mutate) => {
    const server = new FixtureServer();
    mutate(server);
    await expect(openReadOnlyThread(server)).rejects.toThrow('required offline read-only policy');
    expect(server.closeCount).toBe(1);
    expect(server.requests.some(r => r.method === 'turn/start')).toBe(false);
  });

  test('streams only matching root final answer and native child lifecycle without raw child content', async () => {
    const server = new FixtureServer();
    server.initialTurn = async () => {
      server.started(); // Notifications can precede the RPC response.
      server.notify('item/started', { item: { id: 'progress', type: 'agentMessage', phase: 'commentary' } });
      server.notify('item/agentMessage/delta', { itemId: 'progress', delta: 'private commentary' });
      server.notify('item/completed', { item: { id: 'unknown', type: 'agentMessage', phase: null, text: 'unknown' } });
      server.notify('item/completed', { item: { type: 'commandExecution', aggregatedOutput: 'private output' } });
      spawnChild(server);
      server.notify('item/agentMessage/delta', { itemId: 'answer', delta: 'private worker text' }, child, 'child-turn');
      server.notify('item/agentMessage/delta', { itemId: 'answer', delta: 'private stale text' }, root, 'stale-turn');
      server.notify('item/completed', { item: {
        type: 'subAgentActivity', kind: 'completed', agentThreadId: child,
      } }, other);
      server.notify('item/completed', { item: {
        type: 'collabAgentToolCall', tool: 'wait', senderThreadId: root,
        agentsStates: { [child]: { status: 'completed', message: 'private summary' } },
      } });
      finalItem(server);
      server.notify('item/agentMessage/delta', { itemId: 'answer', delta: 'Root ' });
      server.notify('item/agentMessage/delta', { itemId: 'answer', delta: 'answer' });
      finalItem(server, 'item/completed');
      finalItem(server, 'item/completed');
      server.notify('turn/completed', { turn: { ...turn, id: 'stale-turn', status: 'completed' } });
      server.done();
      return { turn };
    };
    const run = await openReadOnlyThread(server);
    const events: CodexReadOnlyTurnEvent[] = [];
    await expect(run.run('Read sample.txt', event => events.push(event))).resolves.toEqual({ status: 'completed' });
    expect(server.requests[3]).toEqual({ method: 'turn/start', params: {
      threadId: root, cwd, approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly', networkAccess: false },
      input: [{ type: 'text', text: 'Read sample.txt', text_elements: [] }],
    } });
    expect(events.map(event => event.type)).toEqual(['tool_start', 'tool_result', 'text_delta', 'text_delta', 'text_complete']);
    expect(events[1]).toMatchObject({ toolName: 'codex_subagent', result: 'Completed', turnId: turn.id });
    expect(events[4]).toEqual({ type: 'text_complete', turnId: turn.id, text: 'Root answer' });
    expect(JSON.stringify(events)).not.toContain('private');
    expect(server.listener).toBeUndefined();
    expect(server.closeCount).toBe(1);
    await expect(run.run('Second turn', () => {})).rejects.toThrow('not available');
  });

  test('interrupt waits for matching turn/started and closes unfinished child activity', async () => {
    const server = new FixtureServer();
    const controller = new AbortController();
    server.initialTurn = async () => {
      server.started();
      spawnChild(server);
      return { turn };
    };
    server.stop = async () => {
      server.notify('item/agentMessage/delta', { itemId: 'answer', delta: 'late text' });
      server.done('interrupted');
      return {};
    };
    const run = await openReadOnlyThread(server);
    const events: CodexReadOnlyTurnEvent[] = [];
    const result = run.run('Read fixture', event => {
      events.push(event);
      if (event.type === 'tool_start') controller.abort();
    }, controller.signal);
    expect(server.requests.some(r => r.method === 'turn/interrupt')).toBe(false);
    await expect(result).resolves.toEqual({ status: 'interrupted', confirmed: true });
    expect(events.map(e => e.type)).toEqual(['tool_start', 'tool_result']);
    expect(events[1]).toMatchObject({ result: 'Interrupted', isError: true });
    expect(server.requests.filter(request => request.method === 'turn/interrupt')).toEqual([
      { method: 'turn/interrupt', params: { threadId: root, turnId: turn.id } },
    ]);
    expect(server.closeCount).toBe(1);
  });

  test('early stop has a finite hard-stop fallback without interrupting the wrong turn', async () => {
    const server = new FixtureServer();
    const run = await openReadOnlyThread(server, undefined, { turnMs: 250, interruptMs: 15 });
    const result = run.run('Read fixture', () => {});
    expect(run.interrupt()).toBe(true);
    server.notify('turn/started', { turn: { ...turn, id: 'foreign' } });
    await expect(result).resolves.toEqual({ status: 'interrupted', confirmed: false });
    expect(server.requests.some(request => request.method === 'turn/interrupt')).toBe(false);
    expect(server.closeCount).toBe(1);
  });

  test('acknowledged interrupt without terminal notification still hard-closes', async () => {
    const server = new FixtureServer();
    const run = await openReadOnlyThread(server, undefined, { turnMs: 250, interruptMs: 30 });
    server.initialTurn = async () => { server.started(); return { turn }; };
    const result = run.run('Read fixture', () => {});
    expect(run.interrupt()).toBe(true);
    await expect(result).resolves.toEqual({ status: 'interrupted', confirmed: false });
    expect(server.requests.some(request => request.method === 'turn/interrupt')).toBe(true);
    expect(server.closeCount).toBe(1);
  });

  test('bounds disconnected turns and never forwards raw server errors', async () => {
    const server = new FixtureServer();
    const run = await openReadOnlyThread(server, undefined, { turnMs: 15, interruptMs: 10 });
    await expect(run.run('Read fixture', () => {})).resolves.toEqual({ status: 'failed', reason: 'deadline' });
    expect(server.closeCount).toBe(1);
    const failed = new FixtureServer();
    failed.initialTurn = async () => { failed.started(); failed.done('failed'); return { turn }; };
    const next = await openReadOnlyThread(failed);
    const events: CodexReadOnlyTurnEvent[] = [];
    await expect(next.run('Read fixture', event => events.push(event))).resolves.toEqual({ status: 'failed', reason: 'codex' });
    expect(events).toEqual([]);
  });

  test('closes on a consumer exception or a pre-aborted signal', async () => {
    const server = new FixtureServer();
    server.initialTurn = async () => { server.started(); finalItem(server, 'item/completed'); return { turn }; };
    const run = await openReadOnlyThread(server);
    await expect(run.run('Read fixture', () => { throw new Error('private'); })).resolves.toEqual({ status: 'failed', reason: 'consumer' });
    expect(server.closeCount).toBe(1);

    const aborted = new FixtureServer();
    const next = await openReadOnlyThread(aborted);
    await expect(next.run('Read fixture', () => {}, AbortSignal.abort())).resolves.toEqual({ status: 'interrupted', confirmed: false });
    expect(aborted.requests.some(request => request.method === 'turn/start')).toBe(false);
    expect(aborted.closeCount).toBe(1);
  });
});
