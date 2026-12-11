import { afterEach, expect, mock, test } from 'bun:test';
import { setNativeCodexSessionRuntime as setHostRuntime } from '@craft-agent/shared/agent/codex';
import type { CodexReadOnlyTurn, CodexReadOnlyTurnEvent, CodexReadOnlyTurnResult } from '../backend/codex/read-only-turn-protocol.ts';
import { AbortReason } from '../backend/types.ts';
import { cleanupModeState } from '../mode-manager.ts';
import {
  isNativeCodexRuntimeConfigured, NativeCodexAgent, NativeCodexWorkspaceUnavailableError,
  setNativeCodexSessionRuntime, type NativeCodexSessionRuntime,
} from '../native-codex-agent.ts';
import { collectEvents, createMockBackendConfig, createMockSession } from './test-utils.ts';

const ROOT = '0192d110-0000-7000-8000-000000000001';
const OTHER = '0192d110-0000-7000-8000-000000000002';
const SAVED = `codex:${ROOT}`;
const PERMISSION_TEST_SESSION = 'native-codex-test-permissions';
const complete = { type: 'complete' } as const;

function mockTurn(threadId = ROOT, run: CodexReadOnlyTurn['run'] = async () => ({ status: 'completed' })) {
  return { threadId, run: mock(run), interrupt: mock(() => true), close: mock(() => {}) };
}

function mockRuntime(open: NativeCodexSessionRuntime) {
  const runtime = mock(open);
  setNativeCodexSessionRuntime(runtime);
  return runtime;
}

afterEach(() => {
  setNativeCodexSessionRuntime(undefined);
  cleanupModeState(PERMISSION_TEST_SESSION);
});

test('persists an opaque native SDK ID and resumes the identical root across turns and reconstruction', async () => {
  const handles: ReturnType<typeof mockTurn>[] = [];
  const runtime = mockRuntime(async () => {
    const handle = mockTurn();
    handles.push(handle);
    return handle;
  });
  const onSdkSessionIdUpdate = mock((_id: string) => {});
  // Even a UUID of the same shape is not proof that an earlier backend's ID is a Codex thread.
  const session = createMockSession({ sdkSessionId: OTHER, branchFromSdkSessionId: OTHER, workingDirectory: '/test/project' });
  const agent = new NativeCodexAgent(createMockBackendConfig({ session, onSdkSessionIdUpdate }));
  expect(agent.getSessionId()).toBeNull();
  expect(agent.supportsBranching).toBe(false);
  expect(await collectEvents(agent.chat('first'))).toEqual([complete]);
  expect(onSdkSessionIdUpdate.mock.calls).toEqual([[SAVED]]);
  expect(agent.getSessionId()).toBe(SAVED);
  expect(await collectEvents(agent.chat('second'))).toEqual([complete]);
  agent.destroy();

  const restored = new NativeCodexAgent(createMockBackendConfig({ session: { ...session, sdkSessionId: SAVED }, onSdkSessionIdUpdate }));
  expect(await collectEvents(restored.chat('after reload'))).toEqual([complete]);
  expect(runtime.mock.calls.map(([options]) => options)).toEqual([undefined, ROOT, ROOT].map(resumeThreadId => ({
    workspaceRootPath: '/test/workspace', workingDirectory: '/test/project', resumeThreadId,
  })));
  expect(onSdkSessionIdUpdate).toHaveBeenCalledTimes(1);
  for (const handle of handles) expect(handle.close).toHaveBeenCalledTimes(1);
});

test('resume failure or a mismatched handle never clears the ID or opens a fresh thread', async () => {
  const mismatched = mockTurn(OTHER);
  const runtime = mockRuntime(async () => {
    if (runtime.mock.calls.length === 1) throw new Error('secret bearer/path from runtime');
    return mismatched;
  });
  const onSdkSessionIdUpdate = mock((_id: string) => {});
  const onSdkSessionIdCleared = mock(() => {});
  const agent = new NativeCodexAgent(createMockBackendConfig({
    session: createMockSession({ sdkSessionId: SAVED }), onSdkSessionIdUpdate, onSdkSessionIdCleared,
  }));
  for (const prompt of ['resume', 'retry resume']) {
    expect(await collectEvents(agent.chat(prompt))).toEqual([
      { type: 'error', message: 'Native Codex could not resume its saved thread.' }, complete,
    ]);
    expect(agent.getSessionId()).toBe(SAVED);
  }
  expect(runtime.mock.calls.map(([options]) => options.resumeThreadId)).toEqual([ROOT, ROOT]);
  expect(mismatched.run).not.toHaveBeenCalled();
  expect(mismatched.close).toHaveBeenCalledTimes(1);
  expect(onSdkSessionIdUpdate).not.toHaveBeenCalled();
  expect(onSdkSessionIdCleared).not.toHaveBeenCalled();
});

test('rejects a malformed native SDK ID without treating it as a fresh conversation', async () => {
  const runtime = mockRuntime(async () => mockTurn());
  const agent = new NativeCodexAgent(createMockBackendConfig({ session: createMockSession({ sdkSessionId: 'codex:malformed' }) }));
  expect(await collectEvents(agent.chat('resume'))).toEqual([
    { type: 'error', message: 'Native Codex saved thread ID is invalid.' }, complete,
  ]);
  expect(runtime).not.toHaveBeenCalled();
});

test('streams text and nested tool lifecycle events into the same Craft chat before completion', async () => {
  const outcome = Promise.withResolvers<CodexReadOnlyTurnResult>();
  const projected: CodexReadOnlyTurnEvent[] = [
    { type: 'tool_start', toolName: 'codex_subagent', toolUseId: 'parent', input: {}, turnId: 'turn' },
    { type: 'tool_start', toolName: 'codex_activity', toolUseId: 'child', parentToolUseId: 'parent', input: {}, turnId: 'turn' },
    { type: 'tool_result', toolUseId: 'child', parentToolUseId: 'parent', result: 'done', isError: false, turnId: 'turn' },
    { type: 'tool_result', toolUseId: 'parent', result: 'done', isError: false, turnId: 'turn' },
    { type: 'text_delta', text: 'ans', turnId: 'turn' },
    { type: 'text_complete', text: 'answer', turnId: 'turn' },
  ];
  const handle = mockTurn(ROOT, async (_text, emit) => {
    for (const event of projected) emit(event);
    return outcome.promise;
  });
  mockRuntime(async () => handle);
  const agent = new NativeCodexAgent(createMockBackendConfig());
  agent.onSpawnSession = mock(async () => { throw new Error('must not spawn a Craft session'); });
  const chat = agent.chat('prompt');
  for (const event of projected) expect(await chat.next()).toEqual({ value: event, done: false });
  expect(agent.isProcessing()).toBe(true);
  expect(agent.onSpawnSession).not.toHaveBeenCalled();
  outcome.resolve({ status: 'completed' });
  expect(await collectEvents(chat)).toEqual([complete]);
  expect(agent.isProcessing()).toBe(false);
});

test('is unavailable without host injection and explains workspace denial without reflecting its details', async () => {
  const agent = new NativeCodexAgent(createMockBackendConfig());
  expect(isNativeCodexRuntimeConfigured()).toBe(false);
  expect(await collectEvents(agent.chat('prompt'))).toEqual([
    { type: 'error', message: 'Native Codex read-only runtime is not configured.' }, complete,
  ]);
  const runtime = mock(async () => { throw new NativeCodexWorkspaceUnavailableError('private path'); });
  setHostRuntime(runtime);
  expect(isNativeCodexRuntimeConfigured()).toBe(true);
  expect(runtime).not.toHaveBeenCalled();
  expect(await collectEvents(agent.chat('prompt'))).toEqual([
    { type: 'error', message: 'Native Codex is not available for this workspace.' }, complete,
  ]);
});

test('accepts only bounded user text and does not connect sources or delegate auxiliary requests', async () => {
  const sync = mock(async () => []);
  const handle = mockTurn();
  const runtime = mockRuntime(async () => handle);
  const agent = new NativeCodexAgent(createMockBackendConfig({
    session: createMockSession({ id: PERMISSION_TEST_SESSION }),
    mcpPool: { sync, disconnectAll: async () => {} } as unknown as NonNullable<ReturnType<typeof createMockBackendConfig>['mcpPool']>,
  }));
  await agent.setSourceServers({ sample: { type: 'http', url: 'https://example.invalid' } }, {}, ['sample']);
  expect(agent.getActiveSourceSlugs()).toEqual([]);
  expect(sync).not.toHaveBeenCalled();
  expect(await agent.runMiniCompletion('title')).toBeNull();
  await expect(agent.queryLlm({ prompt: 'query' })).rejects.toThrow('does not support');
  for (const chat of [
    agent.chat('prompt', [{ type: 'text', path: '/not/read', name: 'file.txt', mimeType: 'text/plain', size: 4 }]),
    agent.chat(' '), agent.chat('a'.repeat(65_537)),
  ]) expect((await collectEvents(chat)).map(event => event.type)).toEqual(['error', 'complete']);
  expect(runtime).not.toHaveBeenCalled();

  agent.setPermissionMode('allow-all');
  agent.respondToPermission('not-a-real-request', true, true);
  const prompt = 'Raw prompt [skill:not-enabled]';
  expect(await collectEvents(agent.chat(prompt, [], { sessionContext: 'hidden context', turnContext: 'hidden guide' }))).toEqual([complete]);
  expect(handle.run.mock.calls[0]?.[0]).toBe(prompt);
  expect(runtime.mock.calls[0]?.[0]).toEqual({ workspaceRootPath: '/test/workspace', workingDirectory: undefined, resumeThreadId: undefined });
});

test('cooperative stop interrupts once, drains tool cleanup and keeps the native thread ID', async () => {
  const started = Promise.withResolvers<(event: CodexReadOnlyTurnEvent) => void>();
  const outcome = Promise.withResolvers<CodexReadOnlyTurnResult>();
  const handle = mockTurn(ROOT, async (_text, emit) => { started.resolve(emit); return outcome.promise; });
  mockRuntime(async () => handle);
  const agent = new NativeCodexAgent(createMockBackendConfig({ session: createMockSession({ sdkSessionId: SAVED }) }));
  const chat = collectEvents(agent.chat('prompt'));
  const emit = await started.promise;
  expect(agent.stopTurn()).toBe(true);
  await agent.abort();
  expect(handle.interrupt).toHaveBeenCalledTimes(1);
  expect(handle.close).not.toHaveBeenCalled();
  const cleanup = { type: 'tool_result', toolUseId: 'child', result: 'Interrupted', isError: true } as const;
  emit(cleanup);
  outcome.resolve({ status: 'interrupted', confirmed: true });
  expect(await chat).toEqual([cleanup, complete]);
  expect(handle.close).toHaveBeenCalledTimes(1);
  expect(agent.getSessionId()).toBe(SAVED);
});

test('stop during open completes promptly; overlapping chats cannot run and a late handle is closed unused', async () => {
  const opening = Promise.withResolvers<CodexReadOnlyTurn>();
  const runtime = mockRuntime(() => opening.promise);
  const onSdkSessionIdUpdate = mock((_id: string) => {});
  const agent = new NativeCodexAgent(createMockBackendConfig({ onSdkSessionIdUpdate }));
  const chat = collectEvents(agent.chat('will stop'));
  expect(agent.stopTurn()).toBe(true);
  expect(await chat).toEqual([complete]);
  expect((await collectEvents(agent.chat('overlap'))).map(event => event.type)).toEqual(['error', 'complete']);
  expect(runtime).toHaveBeenCalledTimes(1);

  const handle = mockTurn();
  opening.resolve(handle);
  await opening.promise;
  expect(handle.run).not.toHaveBeenCalled();
  expect(handle.close).toHaveBeenCalledTimes(1);
  expect(onSdkSessionIdUpdate).not.toHaveBeenCalled();
  expect(agent.isProcessing()).toBe(false);
});

test.each(['hard stop', 'refused interrupt', 'destroy', 'iterator return'])('%s closes an active runner and ignores trailing events', async action => {
  const outcome = Promise.withResolvers<CodexReadOnlyTurnResult>();
  const first = { type: 'text_delta', text: 'partial' } as const;
  let emitEvent: ((event: CodexReadOnlyTurnEvent) => void) | undefined;
  const handle = mockTurn(ROOT, async (_text, emit) => {
    emitEvent = emit;
    emit(first);
    return outcome.promise;
  });
  handle.close.mockImplementation(() => outcome.resolve({ status: 'interrupted', confirmed: false }));
  mockRuntime(async () => handle);
  const agent = new NativeCodexAgent(createMockBackendConfig());
  const chat = agent.chat('prompt');
  expect(await chat.next()).toEqual({ value: first, done: false });
  if (action === 'iterator return') await chat.return(undefined);
  else if (action === 'destroy') agent.dispose();
  else if (action === 'refused interrupt') {
    handle.interrupt.mockReturnValue(false);
    expect(agent.stopTurn()).toBe(true);
  } else agent.forceAbort(AbortReason.UserStop);

  emitEvent?.({ type: 'text_complete', text: 'late' });
  expect(await collectEvents(chat)).toEqual(action === 'iterator return' ? [] : [complete]);
  expect(handle.close).toHaveBeenCalledTimes(1);
  expect(handle.interrupt).toHaveBeenCalledTimes(action === 'refused interrupt' ? 1 : 0);
  expect(agent.isProcessing()).toBe(false);
  if (action === 'destroy') {
    expect((await collectEvents(agent.chat('closed'))).map(event => event.type)).toEqual(['error', 'complete']);
  }
});

test('a failed first turn does not save an ID that may never have materialized', async () => {
  const handle = mockTurn(ROOT, async () => ({ status: 'failed', reason: 'deadline' }));
  let opens = 0;
  const runtime = mockRuntime(async () => ++opens === 1 ? handle : mockTurn());
  const agent = new NativeCodexAgent(createMockBackendConfig());
  expect(await collectEvents(agent.chat('timeout'))).toEqual([
    { type: 'error', message: 'Native Codex turn timed out.' }, complete,
  ]);
  expect(handle.close).toHaveBeenCalledTimes(1);
  expect(agent.getSessionId()).toBeNull();
  expect(await collectEvents(agent.chat('retry first turn'))).toEqual([complete]);
  expect(agent.getSessionId()).toBe(SAVED);
  expect(runtime.mock.calls.map(([options]) => options.resumeThreadId)).toEqual([undefined, undefined]);
});

test('names the fixed open stage or host precondition, but never arbitrary runtime text', async () => {
  const errors = [
    'Codex signed pilot could not open a turn: unsafe operator profile',
    'Sign in to Native Codex in Craft before starting a normal session.',
    'Codex signed pilot could not open a turn: /home/user/.secret token=abc',
    'raw stderr with /home/user/profile path',
  ];
  mockRuntime(async () => { throw new Error(errors.shift()); });
  const agent = new NativeCodexAgent(createMockBackendConfig({ session: createMockSession() }));
  const messages = [];
  for (let i = 0; i < 4; i++) {
    const [event] = await collectEvents(agent.chat('hi'));
    messages.push(event && 'message' in event ? event.message : undefined);
  }
  expect(messages).toEqual([
    'Native Codex could not open a read-only thread (unsafe operator profile).',
    'Sign in to Native Codex in Craft before starting a normal session.',
    'Native Codex could not open a read-only thread.',
    'Native Codex could not open a read-only thread.',
  ]);
  agent.destroy();
});
