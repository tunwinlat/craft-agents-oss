/**
 * #29: a Claude session tool call gets its own abort signal and progress sink from the SDK's `extra`.
 *
 * End to end through the real pieces: getSessionScopedTools' registryTool → the Agent SDK's in-process
 * MCP server → an MCP client (as the Claude Code CLI uses one). Cancelling the client's request is
 * what a Stop does in the CLI (`callTool(..., { signal: <turn abortController> })` → MCP
 * `notifications/cancelled`), and must abort the handler's signal.
 *
 * Isolated: points CRAFT_CONFIG_DIR at an empty temp dir and swaps a registry handler.
 */
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const configDir = mkdtempSync(join(tmpdir(), 'tool-call-options-config-'));
process.env.CRAFT_CONFIG_DIR = configDir;
const workspaceRoot = mkdtempSync(join(tmpdir(), 'tool-call-options-ws-'));

// A fresh config dir, as the app sets one up at startup.
(await import('../../config/storage.ts')).ensureConfigDir();

const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
const { CallToolResultSchema } = await import('@modelcontextprotocol/sdk/types.js');
const { SESSION_TOOL_REGISTRY } = await import('@craft-agent/session-tools-core');
type CallOptions = import('@craft-agent/session-tools-core').SessionToolCallOptions;
const { getSessionScopedTools, registerSessionScopedToolCallbacks, unregisterSessionScopedToolCallbacks } = await import('../session-scoped-tools.ts');
const { createToolProgressReporter, claudeToolCallOptions } = await import('../tool-call-options.ts');

const SESSION_ID = 'tool-call-options-session';
const TOOL = 'mermaid_validate'; // any registry tool: its handler is swapped for a probe
const def = SESSION_TOOL_REGISTRY.get(TOOL)! as { handler: unknown };
const originalHandler = def.handler;
let probe: (ctx: unknown, args: unknown, call?: CallOptions) => Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }>;

beforeAll(() => {
  def.handler = (ctx: unknown, args: unknown, call?: CallOptions) => probe(ctx, args, call);
});
afterAll(() => {
  def.handler = originalHandler;
  unregisterSessionScopedToolCallbacks(SESSION_ID);
  rmSync(configDir, { recursive: true, force: true });
  rmSync(workspaceRoot, { recursive: true, force: true });
});
beforeEach(() => unregisterSessionScopedToolCallbacks(SESSION_ID));

async function connectClient() {
  const server = getSessionScopedTools(SESSION_ID, workspaceRoot, 'ws') as unknown as { instance: { connect(t: unknown): Promise<void> } };
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.instance.connect(serverSide);
  const client = new Client({ name: 'test-cli', version: '0' });
  await client.connect(clientSide);
  return client;
}

test('registryTool hands the call its own abort signal; cancelling the MCP request (Stop) aborts it', async () => {
  let seen: CallOptions | undefined;
  let release!: () => void;
  const started = new Promise<void>(resolve => { release = resolve; });
  let abortedInHandler = false;
  probe = async (_ctx, _args, call) => {
    seen = call;
    release();
    await new Promise<void>(resolve => call?.signal?.addEventListener('abort', () => resolve(), { once: true }));
    abortedInHandler = call?.signal?.aborted === true;
    return { content: [{ type: 'text', text: 'stopped' }] };
  };
  const client = await connectClient();
  const controller = new AbortController();
  const pending = client.callTool({ name: TOOL, arguments: { code: 'graph TD; a-->b' } }, CallToolResultSchema, { signal: controller.signal });
  await started;
  expect(seen?.signal).toBeInstanceOf(AbortSignal);
  expect(seen?.signal?.aborted).toBe(false);
  controller.abort('user stop');
  await expect(pending).rejects.toBeDefined();
  // The server-side signal fires from the client's notifications/cancelled.
  for (let i = 0; i < 50 && !abortedInHandler; i++) await new Promise(r => setTimeout(r, 10));
  expect(abortedInHandler).toBe(true);
  await client.close();
});

test('progress: reaches the session as tool progress (by tool use id) and the CLI as notifications/progress', async () => {
  const updates: Array<{ toolUseId: string; message: string; elapsedSeconds: number }> = [];
  registerSessionScopedToolCallbacks(SESSION_ID, { onToolProgress: update => updates.push(update) });
  probe = async (_ctx, _args, call) => {
    call?.onProgress?.('Generating video (~42%, 120s)');
    call?.onProgress?.('Generating video (~43%, 121s)'); // within the throttle window: dropped
    return { content: [{ type: 'text', text: 'ok' }] };
  };
  const client = await connectClient();
  const notified: Array<{ progress: number; message?: string }> = [];
  const result = await client.callTool(
    { name: TOOL, arguments: { code: 'graph TD; a-->b' }, _meta: { 'claudecode/toolUseId': 'toolu_123' } },
    CallToolResultSchema,
    { onprogress: p => notified.push({ progress: p.progress, message: p.message }) },
  );
  expect(result.isError).toBeFalsy();
  expect(updates).toEqual([{ toolUseId: 'toolu_123', message: 'Generating video (~42%, 120s)', elapsedSeconds: 0 }]);
  for (let i = 0; i < 20 && notified.length === 0; i++) await new Promise(r => setTimeout(r, 5));
  expect(notified).toEqual([{ progress: 1, message: 'Generating video (~42%, 120s)' }]);
  await client.close();
});

test('claudeToolCallOptions: no signal, no tool use id and no token: no options, nothing to report to', () => {
  expect(claudeToolCallOptions(SESSION_ID, undefined)).toEqual({});
  expect(claudeToolCallOptions(SESSION_ID, { signal: 'nope', _meta: { 'claudecode/toolUseId': 5 } })).toEqual({});
});

test('reporter: throttled, repeats dropped, silent after cancellation, never throws', () => {
  const updates: string[] = [];
  registerSessionScopedToolCallbacks(SESSION_ID, { onToolProgress: u => { updates.push(`${u.elapsedSeconds}:${u.message}`); throw new Error('sink failed'); } });
  let now = 1_000;
  const controller = new AbortController();
  const report = createToolProgressReporter({ sessionId: SESSION_ID, toolUseId: 't1', signal: controller.signal, now: () => now, minIntervalMs: 2_000 })!;
  report('a');
  now += 1_000; report('b');         // too soon
  now += 1_500; report('a');         // same as the last one sent
  report('c');                       // 2.5 s after 'a': sent
  now += 5_000; controller.abort(); report('d');
  expect(updates).toEqual(['0:a', '2:c']);
  expect(createToolProgressReporter({ sessionId: SESSION_ID })).toBeUndefined();
});
