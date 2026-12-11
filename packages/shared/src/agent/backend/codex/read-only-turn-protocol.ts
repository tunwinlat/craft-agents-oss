import type { AgentEvent } from '@craft-agent/core';
import type { CodexAppServerClient } from './app-server-client';
import { CodexSubagentActivity } from './subagent-activity';

const MAX_EARLY_EVENTS = 64;
const MAX_MESSAGE_ITEMS = 32;
const MAX_TEXT_LENGTH = 256 * 1024;
const MAX_CHILD_TURNS = 128;
const THREAD_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

export const PILOT_CWD = '/fixture';
export const PILOT_MODEL_URL = 'http://127.0.0.1:1/v1';
export const PILOT_DISABLED_FEATURES = [
  'apps', 'plugins', 'remote_plugin', 'hooks', 'memories', 'browser_use', 'computer_use',
  'image_generation', 'auth_elicitation', 'api_key_cyber_access_programs', 'api_key_model_discovery',
  'code_mode_host', 'multi_agent_v2', 'network_proxy', 'shell_snapshot', 'statsig_gates',
  'unbounded_connection_retries', 'workspace_dependencies',
] as const;

type Rpc = Pick<CodexAppServerClient, 'request' | 'onNotification' | 'close'> & Partial<Pick<CodexAppServerClient, 'onClose' | 'closeAndWait'>>;
type JsonObject = Record<string, unknown>;
type Sink = (event: CodexReadOnlyTurnEvent) => void;

export type CodexReadOnlyTurnEvent = Extract<AgentEvent, {
  type: 'text_delta' | 'text_complete' | 'tool_start' | 'tool_result';
}>;

export type CodexReadOnlyTurnResult =
  | { status: 'completed' }
  | { status: 'failed'; reason: 'codex' | 'transport' | 'protocol' | 'deadline' | 'consumer' }
  | { status: 'interrupted'; confirmed: boolean };

export interface CodexReadOnlyTurn {
  readonly threadId: string;
  /** One text-only turn. The private app-server is closed on every outcome. */
  run(text: string, emit: Sink, signal?: AbortSignal): Promise<CodexReadOnlyTurnResult>;
  /** Request a cooperative stop, with a bounded hard-stop fallback. */
  interrupt(): boolean;
  /** Hard-stop immediately (also use this when abandoning an unopened turn). */
  close(): void;
  /** Optional host synchronization before reusing a writable Codex profile. */
  closeAndWait?(): Promise<void>;
}

function object(value: unknown): JsonObject | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : undefined;
}

function id(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128;
}

export function isPilotThreadId(value: unknown): value is string {
  return typeof value === 'string' && THREAD_ID.test(value);
}

export function isBoundedCodexPrompt(text: unknown): text is string {
  return typeof text === 'string' && text.length <= 64 * 1024 && !!text.trim();
}

function fixtureRoots(value: unknown): boolean {
  return Array.isArray(value) && value.length === 1 && value[0] === PILOT_CWD;
}

/** Internal protocol seam; the public entry point always launches the contained pinned process. */
export async function openReadOnlyThread(
  client: Rpc,
  resumeId?: string,
  limits = { turnMs: 90_000, interruptMs: 5_000 },
): Promise<CodexReadOnlyTurn> {
  try {
    if (resumeId !== undefined && !isPilotThreadId(resumeId)) throw new Error('Invalid thread ID');
    const config = object(object(await client.request('config/read', { cwd: PILOT_CWD }))?.config);
    const agents = object(config?.agents);
    const features = object(config?.features);
    const mcp = object(config?.mcp_servers);
    if (config?.sandbox_mode !== 'read-only' || config.approval_policy !== 'never' ||
        config.web_search !== 'disabled' || config.openai_base_url !== PILOT_MODEL_URL ||
        config.allow_login_shell !== false || object(config.analytics)?.enabled !== false ||
        !mcp || Object.keys(mcp).length !== 0 ||
        agents?.enabled !== true || agents.max_concurrent_threads_per_session !== 2 || agents.max_depth !== 1 ||
        !PILOT_DISABLED_FEATURES.every(key => features?.[key] === false)) {
      throw new Error('Unexpected effective configuration');
    }

    const common = { cwd: PILOT_CWD, approvalPolicy: 'never', sandbox: 'read-only' };
    const result = object(await (resumeId === undefined
      ? client.request('thread/start', { ...common, ephemeral: false })
      : client.request('thread/resume', { ...common, threadId: resumeId, excludeTurns: true })));
    const thread = object(result?.thread);
    const threadId = thread?.id;
    const sandbox = object(result?.sandbox);
    const environments = thread?.environments;
    const environment = Array.isArray(environments) && environments.length === 1 && object(environments[0]);
    if (!isPilotThreadId(threadId) || (resumeId !== undefined && threadId !== resumeId) ||
        thread?.ephemeral !== false || thread.parentThreadId !== null || thread.attachedToThreadId !== null ||
        thread.canAcceptDirectInput !== true || object(thread.status)?.type !== 'idle' ||
        thread.cwd !== PILOT_CWD || result?.cwd !== PILOT_CWD || !fixtureRoots(result.runtimeWorkspaceRoots) ||
        !environment || environment.environmentId !== 'local' || environment.cwd !== PILOT_CWD ||
        !fixtureRoots(environment.runtimeWorkspaceRoots) ||
        !Array.isArray(result.instructionSources) || result.instructionSources.length !== 0 ||
        result.approvalPolicy !== 'never' || sandbox?.type !== 'readOnly' || sandbox.networkAccess !== false) {
      throw new Error('Unexpected root thread policy');
    }

    const inventory = object(await client.request('mcpServerStatus/list', { threadId, detail: 'toolsAndAuthOnly' }));
    if (!Array.isArray(inventory?.data) || inventory.data.length !== 0 || inventory.nextCursor !== null) {
      throw new Error('Unexpected MCP inventory');
    }
    return new ReadOnlyTurn(client, threadId, limits);
  } catch {
    client.close();
    throw new Error('Codex fixture thread could not be opened under the required offline read-only policy');
  }
}

/** Internal: the signed runner must attest this named profile on the idle root first. */
export function createAttestedSignedTurn(client: Rpc, threadId: string, permissions: 'craft_fixture'): CodexReadOnlyTurn {
  return new ReadOnlyTurn(client, threadId, { turnMs: 120_000, interruptMs: 5_000 }, permissions);
}

/** Strip free-form child prompts, summaries, and raw tool content before projection. */
function activityParams(params: JsonObject, item: JsonObject): JsonObject {
  const states = Object.fromEntries(Object.entries(object(item.agentsStates) ?? {}).slice(0, MAX_CHILD_TURNS)
    .map(([key, value]) => [key, { status: object(value)?.status }]));
  return { threadId: params.threadId, item: {
    type: item.type, kind: item.kind, tool: item.tool,
    senderThreadId: id(item.senderThreadId) ? item.senderThreadId : undefined,
    agentThreadId: id(item.agentThreadId) ? item.agentThreadId : undefined,
    receiverThreadIds: Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds.slice(0, MAX_CHILD_TURNS).filter(id) : [],
    agentsStates: states,
  } };
}

class ReadOnlyTurn implements CodexReadOnlyTurn {
  private closed = false;
  private stopRequested = false;
  private started = false;
  private interruptSent = false;
  private turnId?: string;
  private settle?: (result: CodexReadOnlyTurnResult) => void;
  private unlisten?: () => void;
  private unlistenClose?: () => void;
  private clearAbort?: () => void;
  private turnTimer?: ReturnType<typeof setTimeout>;
  private stopTimer?: ReturnType<typeof setTimeout>;
  private emit?: Sink;
  private readonly activity: CodexSubagentActivity;
  private readonly childTurns = new Map<string, string>();
  private readonly finalItems = new Map<string, 'streaming' | 'complete'>();
  private early: Array<{ method: string; params: JsonObject }> = [];
  private earlyBytes = 0;
  private textLength = 0;

  constructor(private readonly client: Rpc, readonly threadId: string,
    private readonly limits: { turnMs: number; interruptMs: number }, private readonly permissions?: 'craft_fixture') {
    this.activity = new CodexSubagentActivity(threadId);
  }

  async run(text: string, emit: Sink, signal?: AbortSignal): Promise<CodexReadOnlyTurnResult> {
    if (this.closed || this.settle) throw new Error('Codex fixture turn is not available');
    if (!isBoundedCodexPrompt(text) || typeof emit !== 'function') {
      this.close();
      throw new Error('Codex fixture turn requires a bounded text prompt and event sink');
    }
    if (signal?.aborted) {
      this.close();
      return { status: 'interrupted', confirmed: false };
    }

    return new Promise(resolve => {
      this.settle = resolve;
      this.emit = emit;
      this.turnTimer = setTimeout(() => this.finish({ status: 'failed', reason: 'deadline' }), this.limits.turnMs);
      const abort = () => this.interrupt();
      signal?.addEventListener('abort', abort, { once: true });
      this.clearAbort = () => signal?.removeEventListener('abort', abort);
      try {
        this.unlisten = this.client.onNotification((method, params) => this.receive(method, params));
        this.unlistenClose = this.client.onClose?.(() => this.finish(this.stopRequested
          ? { status: 'interrupted', confirmed: false } : { status: 'failed', reason: 'transport' }));
      } catch {
        this.finish({ status: 'failed', reason: 'transport' });
        return;
      }
      void this.client.request('turn/start', {
        threadId: this.threadId,
        cwd: PILOT_CWD,
        approvalPolicy: 'never',
        // A legacy override would replace the stricter named profile, not reinforce it.
        ...(this.permissions
          ? { permissions: this.permissions, runtimeWorkspaceRoots: [PILOT_CWD] }
          : { sandboxPolicy: { type: 'readOnly', networkAccess: false } }),
        input: [{ type: 'text', text, text_elements: [] }],
      }).then(result => {
        if (this.closed) return;
        const turn = object(object(result)?.turn);
        if (!id(turn?.id) || turn.status !== 'inProgress' || turn.rootTurnId !== turn.id) {
          this.finish({ status: 'failed', reason: 'protocol' });
          return;
        }
        this.turnId = turn.id;
        const queued = this.early;
        this.early = [];
        for (const event of queued) this.receive(event.method, event.params);
      }).catch(() => this.finish(this.stopRequested
        ? { status: 'interrupted', confirmed: false } : { status: 'failed', reason: 'transport' }));
    });
  }

  interrupt(): boolean {
    if (!this.settle || this.closed) return false;
    if (!this.stopRequested) {
      this.stopRequested = true;
      clearTimeout(this.turnTimer);
      this.stopTimer = setTimeout(() => this.close(), this.limits.interruptMs);
      this.sendInterrupt();
    }
    return true;
  }

  close(): void {
    this.finish({ status: 'interrupted', confirmed: false });
  }

  async closeAndWait(): Promise<void> {
    this.close();
    await this.client.closeAndWait?.();
  }

  private sendInterrupt(): void {
    // 0.176.0 acknowledges turn/start before the turn is available to interrupt.
    if (!this.stopRequested || !this.started || !this.turnId || this.interruptSent || this.closed) return;
    this.interruptSent = true;
    void this.client.request('turn/interrupt', {
      threadId: this.threadId, turnId: this.turnId,
    }, this.limits.interruptMs).catch(() => this.close());
  }

  private receive(method: string, raw: unknown): void {
    if (this.closed) return;
    const params = object(raw);
    const threadId = params?.threadId;
    if (!params || !id(threadId)) return;
    const root = threadId === this.threadId;
    const item = object(params.item);
    const activity = item?.type === 'subAgentActivity' || item?.type === 'collabAgentToolCall';
    if (method !== 'turn/started' && !(root && method === 'turn/completed') &&
        !(root && method === 'item/agentMessage/delta') &&
        !((method === 'item/started' || method === 'item/completed') &&
          (activity || (root && item?.type === 'agentMessage')))) return;

    if (!this.turnId) {
      this.earlyBytes += JSON.stringify(params).length;
      if (this.early.length >= MAX_EARLY_EVENTS || this.earlyBytes > MAX_TEXT_LENGTH) {
        this.finish({ status: 'failed', reason: 'protocol' });
      } else {
        this.early.push({ method, params });
      }
      return;
    }

    const turn = object(params.turn);
    if (method === 'turn/started') {
      if (root && turn?.id === this.turnId && turn.status === 'inProgress') {
        this.started = true;
        this.sendInterrupt();
      } else if (!root && turn?.rootTurnId === this.turnId && id(turn.id) && this.childTurns.size < MAX_CHILD_TURNS) {
        this.childTurns.set(threadId, turn.id);
      }
    } else if (method === 'turn/completed' && turn?.id === this.turnId) {
      if (turn.status === 'interrupted') this.finish({ status: 'interrupted', confirmed: true });
      else if (turn.status === 'completed') this.finish({ status: 'completed' });
      else this.finish({ status: 'failed', reason: turn.status === 'failed' ? 'codex' : 'protocol' });
    } else if (this.started && !this.stopRequested) {
      if (root ? params.turnId !== this.turnId : !id(params.turnId) || this.childTurns.get(threadId) !== params.turnId) return;
      if (activity && item) {
        for (const event of this.activity.onNotification(method, activityParams(params, item), this.turnId)) {
          this.publish(event);
        }
      } else if (root) {
        this.answer(method, params, item, this.turnId);
      }
    }
  }

  private answer(method: string, params: JsonObject, item: JsonObject | undefined, turnId: string): void {
    const itemId = method === 'item/agentMessage/delta' ? params.itemId : item?.id;
    if (!id(itemId)) return;
    const state = this.finalItems.get(itemId);
    if (state === 'complete') return;
    if (method === 'item/agentMessage/delta') {
      if (state === 'streaming' && typeof params.delta === 'string' && this.countText(params.delta)) {
        this.publish({ type: 'text_delta', turnId, text: params.delta });
      }
    } else if (item?.phase === 'final_answer') {
      if (this.finalItems.size >= MAX_MESSAGE_ITEMS && !state) {
        this.finish({ status: 'failed', reason: 'protocol' });
      } else if (method === 'item/started') {
        this.finalItems.set(itemId, 'streaming');
      } else if (typeof item.text === 'string' && this.countText(item.text)) {
        this.finalItems.set(itemId, 'complete');
        this.publish({ type: 'text_complete', turnId, text: item.text });
      }
    }
  }

  private countText(text: string): boolean {
    this.textLength += text.length;
    if (this.textLength <= MAX_TEXT_LENGTH) return true;
    this.finish({ status: 'failed', reason: 'protocol' });
    return false;
  }

  private publish(event: CodexReadOnlyTurnEvent): void {
    if (this.closed) return;
    try { this.emit?.(event); }
    catch { this.finish({ status: 'failed', reason: 'consumer' }, false); }
  }

  private finish(result: CodexReadOnlyTurnResult, publishCleanup = true): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.turnTimer);
    clearTimeout(this.stopTimer);
    this.unlisten?.();
    this.unlistenClose?.();
    this.clearAbort?.();
    this.client.close();
    this.early = [];
    if (publishCleanup) {
      try { for (const event of this.activity.interruptAll()) this.emit?.(event); }
      catch { result = { status: 'failed', reason: 'consumer' }; }
    }
    this.emit = undefined;
    this.settle?.(result);
    this.settle = undefined;
  }
}
