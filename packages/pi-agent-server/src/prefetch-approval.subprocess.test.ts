import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * #121, at the subprocess level: when one assistant message holds two `call_llm` calls, the
 * subprocess starts them early (so they run together), but a call is only sent for execution after
 * its pre-tool-use approval. Drives the real src/index.ts and the real Pi SDK loop over the JSONL
 * protocol, offline: test-fixtures/fake-tool-call-provider.ts is the model (one message with
 * `call_a` and `call_b`, then "done"), and this test plays the main process, answering every
 * `pre_tool_use_request` and `tool_execute_request` itself.
 *
 * The wiring covered here (message_end -> ToolPrefetcher.start, wrapSingleTool -> approveToolInput,
 * proxy execute -> consumeResult) is what tool-prefetch.test.ts cannot see.
 */

const serverPath = join(import.meta.dir, 'index.ts');
const fakeProviderPath = join(import.meta.dir, 'test-fixtures', 'fake-tool-call-provider.ts');
const WAIT_MS = 20_000;
const ENDPOINT_URL = 'https://llm.example.com/v1';

const CALL_LLM = {
  name: 'call_llm',
  description: 'Call a model with a prompt and optional attachments',
  inputSchema: {
    type: 'object',
    properties: {
      prompt: { type: 'string' },
      attachments: { type: 'array', items: { type: 'string' } },
    },
    required: ['prompt'],
  },
};

let scratchDir: string;
let servers: Server[] = [];

beforeEach(() => {
  scratchDir = mkdtempSync(join(tmpdir(), 'pi-prefetch-approval-'));
  mkdirSync(join(scratchDir, 'plans'), { recursive: true });
});

afterEach(() => {
  for (const server of servers) server.stop();
  servers = [];
  rmSync(scratchDir, { recursive: true, force: true });
});

interface ProtocolMessage {
  type: string;
  requestId?: string;
  toolName?: string;
  toolCallId?: string;
  args?: Record<string, unknown>;
  input?: Record<string, unknown>;
  event?: { type: string };
}

type Decision = { action: 'allow' } | { action: 'block'; reason: string } | { action: 'modify'; input: Record<string, unknown> };

class Server {
  private child: ChildProcessWithoutNullStreams;
  private buffer = '';
  /** Every message the subprocess sent, in order. */
  protocol: ProtocolMessage[] = [];
  /** Subprocess stderr (debug log and the fake provider's MODEL_* lines). */
  log = '';

  constructor() {
    this.child = spawn(process.execPath, ['--preload', fakeProviderPath, serverPath], {
      cwd: scratchDir,
      env: { PATH: process.env.PATH, HOME: scratchDir, TMPDIR: scratchDir },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child.stdout.on('data', (chunk: Buffer) => {
      this.buffer += chunk.toString();
      let newline: number;
      while ((newline = this.buffer.indexOf('\n')) !== -1) {
        const line = this.buffer.slice(0, newline).trim();
        this.buffer = this.buffer.slice(newline + 1);
        if (!line.startsWith('{')) continue;
        try {
          this.protocol.push(JSON.parse(line));
        } catch {
          // not a protocol line
        }
      }
    });
    this.child.stderr.on('data', (chunk: Buffer) => { this.log += chunk.toString(); });
    servers.push(this);
  }

  send(message: object): void {
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  async until(describe: string, predicate: () => boolean): Promise<void> {
    const deadline = Date.now() + WAIT_MS;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error(`timed out waiting for ${describe}; protocol: ${JSON.stringify(this.protocol.map(m => [m.type, m.toolCallId ?? m.event?.type]))}\nlog:\n${this.log.slice(-3000)}`);
  }

  ofType(type: string, toolCallId?: string): ProtocolMessage[] {
    return this.protocol.filter(m => m.type === type && (toolCallId === undefined || m.toolCallId === toolCallId));
  }

  /** Position of the first message of `type` for `toolCallId` (-1 when none). */
  indexOf(type: string, toolCallId: string): number {
    return this.protocol.findIndex(m => m.type === type && m.toolCallId === toolCallId);
  }

  respondToApproval(toolCallId: string, decision: Decision): void {
    const request = this.ofType('pre_tool_use_request', toolCallId)[0]!;
    this.send({ type: 'pre_tool_use_response', requestId: request.requestId, ...decision });
  }

  respondToExecution(toolCallId: string, content: string): void {
    const request = this.ofType('tool_execute_request', toolCallId)[0]!;
    this.send({ type: 'tool_execute_response', requestId: request.requestId, result: { content, isError: false } });
  }

  async prompt(): Promise<void> {
    this.send({
      type: 'init',
      apiKey: '',
      cwd: scratchDir,
      thinkingLevel: 'off',
      workspaceRootPath: scratchDir,
      sessionId: 'prefetch-approval-test',
      sessionPath: join(scratchDir, 'session'),
      workingDirectory: scratchDir,
      plansFolderPath: join(scratchDir, 'plans'),
      providerType: 'pi_compat',
      authType: 'api_key_with_endpoint',
      baseUrl: ENDPOINT_URL,
      customEndpoint: { api: 'openai-completions' },
      customModels: ['endpoint-model'],
      model: 'endpoint-model',
      piAuthProvider: 'openai',
      piAuth: { provider: 'openai', credential: { type: 'api_key', key: 'sk-test-key' } },
    });
    await this.until('ready', () => this.ofType('ready').length > 0);
    this.send({ type: 'register_tools', tools: [CALL_LLM] });
    this.send({ type: 'prompt', id: 'p1', message: 'summarize both', systemPrompt: 'You are a test.' });
  }

  async untilTurnEnds(): Promise<void> {
    await this.until('agent_end', () => this.protocol.some(m => m.type === 'event' && m.event?.type === 'agent_end'));
  }

  stop(): void {
    this.child.kill();
  }
}

const A = 'call_a';
const B = 'call_b';

describe('Pi subprocess: prefetched call_llm calls are approved before they execute (#121)', () => {
  it('asks for approval first, never asks twice, and runs both unblocked calls together', async () => {
    const server = new Server();
    await server.prompt();

    await server.until('both approvals requested', () => server.ofType('pre_tool_use_request', A).length > 0 && server.ofType('pre_tool_use_request', B).length > 0);
    // Nothing has been approved yet, so nothing may be executing
    expect(server.ofType('tool_execute_request')).toEqual([]);

    server.respondToApproval(A, { action: 'allow' });
    server.respondToApproval(B, { action: 'allow' });

    // Both requests are in flight before either one is answered
    await server.until('both execute requests', () => server.ofType('tool_execute_request', A).length > 0 && server.ofType('tool_execute_request', B).length > 0);
    expect(server.indexOf('pre_tool_use_request', A)).toBeLessThan(server.indexOf('tool_execute_request', A));
    expect(server.indexOf('pre_tool_use_request', B)).toBeLessThan(server.indexOf('tool_execute_request', B));

    server.respondToExecution(B, 'result B');
    server.respondToExecution(A, 'result A');
    await server.untilTurnEnds();

    // One approval and one execution per call: the SDK reaching the call asks nothing more
    expect(server.ofType('pre_tool_use_request', A)).toHaveLength(1);
    expect(server.ofType('pre_tool_use_request', B)).toHaveLength(1);
    expect(server.ofType('tool_execute_request', A)).toHaveLength(1);
    expect(server.ofType('tool_execute_request', B)).toHaveLength(1);
    expect(server.log).toContain('MODEL_SAW call_a result A');
    expect(server.log).toContain('MODEL_SAW call_b result B');
  }, WAIT_MS * 2);

  it('a blocked call sends no tool_execute_request and the model gets the block reason; the other call still runs', async () => {
    const server = new Server();
    await server.prompt();

    await server.until('both approvals requested', () => server.ofType('pre_tool_use_request', A).length > 0 && server.ofType('pre_tool_use_request', B).length > 0);
    server.respondToApproval(B, { action: 'block', reason: 'Protected file: credentials.enc' });
    server.respondToApproval(A, { action: 'allow' });

    await server.until('execute request for the unblocked call', () => server.ofType('tool_execute_request', A).length > 0);
    server.respondToExecution(A, 'result A');
    await server.untilTurnEnds();

    expect(server.ofType('tool_execute_request', B)).toEqual([]);
    expect(server.ofType('tool_execute_request', A)).toHaveLength(1);
    expect(server.ofType('pre_tool_use_request', B)).toHaveLength(1);
    expect(server.log).toContain('MODEL_SAW call_b');
    expect(server.log).toMatch(/MODEL_SAW call_b .*Protected file: credentials\.enc/);
    expect(server.log).toContain('MODEL_SAW call_a result A');
  }, WAIT_MS * 2);

  it('Ask: nothing runs while the user has not answered; a call executes only once its approval arrives', async () => {
    const server = new Server();
    await server.prompt();

    await server.until('both approvals requested', () => server.ofType('pre_tool_use_request', A).length > 0 && server.ofType('pre_tool_use_request', B).length > 0);
    server.respondToApproval(A, { action: 'allow' });
    await server.until('execute request for the approved call', () => server.ofType('tool_execute_request', A).length > 0);

    // B is still waiting for the user: let the loop run, then check it was not sent
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(server.ofType('tool_execute_request', B)).toEqual([]);

    server.respondToApproval(B, { action: 'allow' });
    await server.until('execute request for B after approval', () => server.ofType('tool_execute_request', B).length > 0);
    server.respondToExecution(A, 'result A');
    server.respondToExecution(B, 'result B');
    await server.untilTurnEnds();
  }, WAIT_MS * 2);

  it('modify: the request carries the approved input, without the model\'s original or UI metadata', async () => {
    const server = new Server();
    await server.prompt();

    await server.until('both approvals requested', () => server.ofType('pre_tool_use_request', A).length > 0 && server.ofType('pre_tool_use_request', B).length > 0);
    server.respondToApproval(A, { action: 'allow' });
    server.respondToApproval(B, { action: 'modify', input: { prompt: 'summarize B', attachments: [], _intent: 'ui only' } });

    await server.until('both execute requests', () => server.ofType('tool_execute_request', A).length > 0 && server.ofType('tool_execute_request', B).length > 0);
    expect(server.ofType('tool_execute_request', B)[0]!.args).toEqual({ prompt: 'summarize B', attachments: [] });
    expect(server.ofType('tool_execute_request', A)[0]!.args).toEqual({ prompt: 'summarize A' });
    server.respondToExecution(A, 'result A');
    server.respondToExecution(B, 'result B');
    await server.untilTurnEnds();
  }, WAIT_MS * 2);
});
