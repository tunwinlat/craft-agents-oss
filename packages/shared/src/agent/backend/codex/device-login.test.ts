import { describe, expect, test } from 'bun:test';
import { startCodexDeviceLogin } from './device-login.ts';

function fakeRpc(overrides: Record<string, unknown> = {}, beforeStartReply?: (emit: ReturnType<typeof makeEmitter>) => void) {
  const listeners = new Set<(method: string, params: unknown) => void>();
  const emit = makeEmitter(listeners);
  const closeListeners = new Set<() => void>();
  const calls: { method: string; params?: object }[] = [];
  return {
    calls,
    emit,
    listenerCount: () => listeners.size + closeListeners.size,
    onClose(listener: () => void) {
      closeListeners.add(listener);
      return () => { closeListeners.delete(listener); };
    },
    close() { for (const listener of closeListeners) listener(); },
    async request(method: string, params?: object) {
      calls.push({ method, params });
      if (method === 'account/login/cancel') return { status: 'canceled' };
      beforeStartReply?.(emit);
      return {
        type: 'chatgptDeviceCode', loginId: 'native-login',
        verificationUrl: 'https://auth.openai.com/codex/device', userCode: 'TEST-123', ...overrides,
      };
    },
    onNotification(listener: (method: string, params: unknown) => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

function makeEmitter(listeners: Set<(method: string, params: unknown) => void>) {
  return (loginId: string, success = true, method = 'account/login/completed') => {
    for (const listener of listeners) listener(method, { loginId, success });
  };
}

describe('Codex device-code login', () => {
  test('uses the official login type and ignores other attempts, even when delivered first', async () => {
    const rpc = fakeRpc({}, emit => emit('other-login'));
    const flow = await startCodexDeviceLogin(rpc);
    expect(rpc.calls).toEqual([{ method: 'account/login/start', params: { type: 'chatgptDeviceCode' } }]);
    expect(flow.verificationUrl).toBe('https://auth.openai.com/codex/device');
    expect(flow.userCode).toBe('TEST-123');
    rpc.emit('other-login');
    rpc.emit('native-login', true, 'account/updated');
    expect(rpc.listenerCount()).toBe(2);
    rpc.emit('native-login');
    expect(await flow.completion).toBe('connected');
    expect(rpc.listenerCount()).toBe(0);
  });

  test('captures matching completion before the start promise returns', async () => {
    const rpc = fakeRpc({}, emit => emit('native-login'));
    expect(await (await startCodexDeviceLogin(rpc)).completion).toBe('connected');
    expect(rpc.listenerCount()).toBe(0);
  });

  test('cancel resolves locally, cancels the matching Codex flow, and ignores late success', async () => {
    const rpc = fakeRpc();
    const flow = await startCodexDeviceLogin(rpc);
    await flow.cancel();
    rpc.emit('native-login');
    expect(await flow.completion).toBe('canceled');
    expect(rpc.calls.at(-1)).toEqual({ method: 'account/login/cancel', params: { loginId: 'native-login' } });
    expect(rpc.listenerCount()).toBe(0);
  });

  test('expires and cancels a flow that does not finish', async () => {
    const rpc = fakeRpc();
    const flow = await startCodexDeviceLogin(rpc, 5);
    await Bun.sleep(20);
    expect(await flow.completion).toBe('expired');
    expect(rpc.calls.at(-1)?.method).toBe('account/login/cancel');
    expect(rpc.listenerCount()).toBe(0);
  });

  test('reports the end of an attempt if the runtime disconnects', async () => {
    const rpc = fakeRpc();
    const flow = await startCodexDeviceLogin(rpc);
    rpc.close();
    expect(await flow.completion).toBe('failed');
    expect(rpc.listenerCount()).toBe(0);
  });

  test('rejects an untrusted verification link and cancels the corresponding flow', async () => {
    const rpc = fakeRpc({ verificationUrl: 'https://auth.openai.com.example.net/codex/device' });
    await expect(startCodexDeviceLogin(rpc)).rejects.toThrow('Unexpected OpenAI verification URL');
    expect(rpc.calls.at(-1)?.method).toBe('account/login/cancel');
    expect(rpc.listenerCount()).toBe(0);
  });
});
