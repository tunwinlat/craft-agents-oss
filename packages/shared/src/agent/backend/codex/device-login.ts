interface AccountRpc {
  request(method: string, params?: object, timeoutMs?: number): Promise<unknown>;
  onNotification(listener: (method: string, params: unknown) => void): () => void;
  onClose?(listener: () => void): () => void;
}

export type CodexLoginOutcome = 'connected' | 'failed' | 'canceled' | 'expired';

export interface CodexDeviceLogin {
  readonly verificationUrl: string;
  readonly userCode: string;
  readonly completion: Promise<CodexLoginOutcome>;
  cancel(): Promise<void>;
}

const MAX_WAIT_MS = 15 * 60_000;

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function checkVerificationUrl(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Missing OpenAI verification URL');
  const url = new URL(value);
  if (url.origin !== 'https://auth.openai.com' || url.username || url.password) {
    throw new Error('Unexpected OpenAI verification URL');
  }
  return url.href;
}

/** Begin one login on a dedicated, connection-scoped client using a private Codex profile. */
export async function startCodexDeviceLogin(rpc: AccountRpc, maxWaitMs = MAX_WAIT_MS): Promise<CodexDeviceLogin> {
  let loginId: string | undefined;
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribeClose: (() => void) | undefined;
  let resolveCompletion!: (outcome: CodexLoginOutcome) => void;
  // Notifications can arrive in the same stdout read as the start response.
  const early = new Map<string, CodexLoginOutcome>();
  const completion = new Promise<CodexLoginOutcome>(resolve => { resolveCompletion = resolve; });
  function settle(outcome: CodexLoginOutcome) {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    unsubscribe();
    unsubscribeClose?.();
    early.clear();
    resolveCompletion(outcome);
  }
  const unsubscribe = rpc.onNotification((method, params) => {
    if (method !== 'account/login/completed') return;
    const event = object(params);
    if (typeof event?.loginId !== 'string' || typeof event.success !== 'boolean') return;
    const outcome = event.success ? 'connected' : 'failed';
    if (loginId === event.loginId) settle(outcome);
    else if (!loginId && early.size < 8) early.set(event.loginId, outcome);
  });
  unsubscribeClose = rpc.onClose?.(() => settle('failed'));
  async function stop(outcome: 'canceled' | 'expired') {
    if (settled) return;
    settle(outcome);
    await rpc.request('account/login/cancel', { loginId }).catch(() => undefined);
  }
  try {
    const reply = object(await rpc.request('account/login/start', { type: 'chatgptDeviceCode' }));
    if (reply?.type !== 'chatgptDeviceCode' || typeof reply.loginId !== 'string' || !reply.loginId) {
      throw new Error('Codex did not start a ChatGPT device-code login');
    }
    loginId = reply.loginId;
    if (settled) throw new Error('Codex app-server disconnected during sign-in');
    const verificationUrl = checkVerificationUrl(reply.verificationUrl);
    if (typeof reply.userCode !== 'string' || !/^[A-Z0-9-]{4,32}$/i.test(reply.userCode)) {
      throw new Error('Codex returned an invalid one-time code');
    }
    const bufferedOutcome = early.get(loginId);
    early.clear();
    if (bufferedOutcome) settle(bufferedOutcome);
    else {
      timer = setTimeout(() => { void stop('expired'); }, maxWaitMs);
      timer.unref();
    }
    return { verificationUrl, userCode: reply.userCode, completion, cancel: () => stop('canceled') };
  } catch (error) {
    settle('failed');
    if (loginId) await rpc.request('account/login/cancel', { loginId }).catch(() => undefined);
    throw error;
  }
}
