import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PiAgent } from '../pi-agent.ts';
import { NativeCodexAgent } from '../native-codex-agent.ts';
import { AbortReason } from '../backend/types.ts';
import { EventQueue } from '../backend/event-queue.ts';
import { CodexTurnEventMapper } from '../backend/codex/event-mapper.ts';
import type { BackendConfig } from '../backend/types.ts';
import { registerSessionScopedToolCallbacks, unregisterSessionScopedToolCallbacks } from '../session-scoped-tool-callback-registry.ts';
import type { SessionToolCallOptions } from '@craft-agent/session-tools-core';
import { createMockBackendConfig, createMockSession, createMockWorkspace } from './test-utils.ts';

// #29: Pi and native Codex run session-registry handlers themselves; a media call there gets the
// turn's abort signal (Stop cancels it) and a progress sink keyed by the UI's tool use id.

const THREAD = 'thread-29';
const TURN = 'turn-29';

/** A media capability whose video call waits for its signal, reporting progress first. */
function mediaProbe(agent: object) {
  const seen: Array<SessionToolCallOptions | undefined> = [];
  let started!: () => void;
  const running = new Promise<void>(resolve => { started = resolve; });
  const media = {
    describe: () => '',
    generateImage: async () => { throw new Error('unused'); },
    editImage: async () => { throw new Error('unused'); },
    generateVideo: async (_req: unknown, call?: SessionToolCallOptions) => {
      seen.push(call);
      call?.onProgress?.('Generating video (~5%, 3s)');
      started();
      await new Promise<void>((_resolve, reject) => {
        const fail = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        if (call?.signal?.aborted) fail();
        call?.signal?.addEventListener('abort', fail, { once: true });
      });
      throw new Error('unreachable');
    },
  };
  (agent as any).getSessionToolContext = () => ({ media });
  return { seen, running };
}

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

describe('Pi: session tool calls get the turn\'s abort signal (#29)', () => {
  it('Stop (forceAbort) cancels a running generate_video with a clean result; progress goes to the session', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pi-tool-signal-'));
    dirs.push(root);
    const sessionId = 'pi-tool-signal';
    const agent = new PiAgent({
      provider: 'pi',
      workspace: { id: 'ws-test', name: 'Test', rootPath: root },
      session: { id: sessionId, workspaceRootPath: root, createdAt: Date.now(), lastUsedAt: Date.now() },
      isHeadless: true,
      mcpPool: { getProxyToolDefs: () => [] },
    } as unknown as BackendConfig);
    const updates: Array<{ toolUseId: string; message: string }> = [];
    registerSessionScopedToolCallbacks(sessionId, { onToolProgress: u => updates.push({ toolUseId: u.toolUseId, message: u.message }) });
    const sent: any[] = [];
    (agent as any).send = (msg: unknown) => { sent.push(msg); };
    const { seen, running } = mediaProbe(agent);
    // The subprocess asks for approval before every execute request (#121).
    (agent as any).recordPreToolUseApproval('pi-call-1', 'mcp__session__generate_video');
    try {
      const done = (agent as any).handleToolExecuteRequest({
        requestId: 'r1', toolName: 'mcp__session__generate_video', toolCallId: 'pi-call-1', args: { prompt: 'a fox' },
      }) as Promise<void>;
      await running;
      expect(seen[0]?.signal?.aborted).toBe(false);
      agent.forceAbort(AbortReason.UserStop);
      await done;
      expect(seen[0]?.signal?.aborted).toBe(true);
      expect(sent.filter(m => m.type === 'tool_execute_response')).toEqual([{ type: 'tool_execute_response', requestId: 'r1', result: { content: '[ERROR] Video generation cancelled.', isError: true } }]);
      expect(updates).toEqual([{ toolUseId: 'pi-call-1', message: 'Generating video (~5%, 3s)' }]);
    } finally {
      unregisterSessionScopedToolCallbacks(sessionId);
      (agent as any).destroy?.();
    }
  });
});

describe('native Codex: Craft tool calls get the live turn\'s abort signal (#29)', () => {
  function codexAgent(sessionId: string) {
    const root = mkdtempSync(join(tmpdir(), 'codex-tool-signal-'));
    dirs.push(root);
    const workspace = createMockWorkspace({ rootPath: join(root, 'workspace') });
    mkdirSync(join(root, 'workspace', 'sessions', sessionId), { recursive: true });
    const agent = new NativeCodexAgent(createMockBackendConfig({
      provider: 'codex', model: 'codex/gpt-6.2-sol', workspace,
      session: createMockSession({ id: sessionId, workspaceRootPath: workspace.rootPath }),
    }));
    agent.setPermissionMode('allow-all');
    const internals = agent as unknown as { active: any; threadId: string | null };
    internals.threadId = THREAD;
    internals.active = {
      events: new EventQueue(), mapper: new CodexTurnEventMapper(THREAD, TURN), turnId: TURN, threadId: THREAD,
      early: [], stopped: false, settled: false, turnKnown: Promise.resolve(), markTurnKnown: () => {}, resolve: () => {},
    };
    return { agent, active: internals.active };
  }

  const toolCall = (agent: NativeCodexAgent, callId: string) => (agent as unknown as { handleServerRequest(m: string, p: unknown): Promise<any> })
    .handleServerRequest('item/tool/call', {
      threadId: THREAD, turnId: TURN, callId, namespace: null, tool: 'craft_call_tool',
      arguments: { tool: 'mcp__session__generate_video', arguments: { prompt: 'a fox' } },
    });

  it('Stop cancels a running generate_video; progress goes to the session under the call id', async () => {
    const sessionId = 'codex-tool-signal';
    const { agent } = codexAgent(sessionId);
    const updates: Array<{ toolUseId: string; message: string }> = [];
    registerSessionScopedToolCallbacks(sessionId, { onToolProgress: u => updates.push({ toolUseId: u.toolUseId, message: u.message }) });
    const { seen, running } = mediaProbe(agent);
    try {
      const pending = toolCall(agent, 'codex-item-1');
      await running;
      expect(seen[0]?.signal?.aborted).toBe(false);
      agent.stopTurn();
      const answer = await pending;
      expect(seen[0]?.signal?.aborted).toBe(true);
      expect(answer).toEqual({ success: false, contentItems: [{ type: 'inputText', text: '[ERROR] Video generation cancelled.' }] });
      expect(updates).toEqual([{ toolUseId: 'codex-item-1', message: 'Generating video (~5%, 3s)' }]);
    } finally {
      unregisterSessionScopedToolCallbacks(sessionId);
      agent.destroy();
    }
  });

  it('the turn ending (settle) cancels a Craft tool still running', async () => {
    const { agent, active } = codexAgent('codex-tool-settle');
    const { seen, running } = mediaProbe(agent);
    try {
      const pending = toolCall(agent, 'codex-item-2');
      await running;
      (agent as any).settle(active);
      await pending;
      expect(seen[0]?.signal?.aborted).toBe(true);
    } finally {
      agent.destroy();
    }
  });
});
