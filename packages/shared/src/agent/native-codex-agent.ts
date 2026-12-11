import type { AgentEvent } from '@craft-agent/core/types';
import type { Workspace } from '../config/storage.ts';
import type { FileAttachment } from '../utils/files.ts';
import { EventQueue } from './backend/event-queue.ts';
import { isBoundedCodexPrompt, isPilotThreadId, type CodexReadOnlyTurn } from './backend/codex/read-only-turn-protocol.ts';
import { getNativeCodexSessionRuntime, NativeCodexWorkspaceUnavailableError, type NativeCodexSessionRuntime } from './backend/codex/session-runtime.ts';
import type { AbortReason, BackendConfig, ChatOptions, SdkMcpServerConfig } from './backend/types.ts';
import { BaseAgent } from './base-agent.ts';
import type { LLMQueryRequest, LLMQueryResult } from './llm-tool.ts';

export {
  isNativeCodexRuntimeConfigured, NativeCodexWorkspaceUnavailableError,
  setNativeCodexSessionRuntime, type NativeCodexSessionRuntime,
} from './backend/codex/session-runtime.ts';

// Craft stores an opaque SDK ID in a shared field; a bare UUID has no provider provenance.
const SDK_ID_PREFIX = 'codex:';

// Fixed, path-free host messages that are safe and useful to show verbatim.
const SIGNED_STAGE_PREFIX = 'Codex signed pilot could not open a turn: ';
const SAFE_STAGE = /^[a-z][a-z /-]{0,80}$/;
const SAFE_HOST_MESSAGES = new Set([
  'Another Native Codex action is running.',
  'Sign in to Native Codex in Craft before starting a normal session.',
  'Native Codex is closing.',
]);

/** Add a fixed diagnostic to `failure` without reflecting arbitrary runtime text. */
function describeOpenFailure(failure: string, error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  if (SAFE_HOST_MESSAGES.has(message)) return message;
  if (message.startsWith(SIGNED_STAGE_PREFIX)) {
    const stage = message.slice(SIGNED_STAGE_PREFIX.length);
    if (SAFE_STAGE.test(stage)) return `${failure.replace(/\.$/, '')} (${stage}).`;
  }
  return failure;
}

interface ActiveTurn {
  events: EventQueue;
  handle?: CodexReadOnlyTurn;
  stopped: boolean;
}

/** Text-only Craft session adapter for the host-supplied read-only Codex runner. */
export class NativeCodexAgent extends BaseAgent {
  protected backendName = 'Native Codex';
  protected override _supportsBranching = false;
  private sdkSessionId: string | null;
  private active?: ActiveTurn;
  private destroyed = false;

  constructor(config: BackendConfig) {
    super(config, 'codex/auto');
    this.sdkSessionId = this.codexSdkId(config.session?.sdkSessionId);
  }

  override getSessionId(): string | null {
    return this.sdkSessionId;
  }

  override setSessionId(sessionId: string | null): void {
    this.forceAbort();
    this.sdkSessionId = this.codexSdkId(sessionId);
  }

  override setWorkspace(workspace: Workspace): void {
    this.setSessionId(null);
    super.setWorkspace(workspace);
  }

  override clearHistory(): void {
    this.setSessionId(null);
    this.config.onSdkSessionIdCleared?.();
    super.clearHistory();
  }

  private codexSdkId(id?: string | null): string | null {
    return id?.startsWith(SDK_ID_PREFIX) ? id : null;
  }

  override chat(message: string, attachments?: FileAttachment[], _options?: ChatOptions): AsyncGenerator<AgentEvent> {
    // Do not inject workspace skills, source paths, branch history or host context into the pilot.
    return this.chatImpl(message, attachments);
  }

  protected async *chatImpl(message: string, attachments?: FileAttachment[]): AsyncGenerator<AgentEvent> {
    const runtime = getNativeCodexSessionRuntime();
    const error = this.destroyed ? 'Native Codex agent is closed.'
      : this.active ? 'Native Codex already has a turn in progress.'
      : attachments?.length ? 'Native Codex accepts text only; remove attachments and try again.'
      : !isBoundedCodexPrompt(message) ? 'Native Codex requires a non-empty prompt of up to 65,536 characters.'
      : undefined;
    if (error || !runtime) {
      yield { type: 'error', message: error ?? 'Native Codex read-only runtime is not configured.' };
      yield { type: 'complete' };
      return;
    }

    const active: ActiveTurn = { events: new EventQueue(), stopped: false };
    this.active = active;
    void this.runTurn(active, runtime, message);
    try {
      yield* active.events.drain();
    } finally {
      if (this.active === active && !active.stopped) this.forceAbort();
    }
  }

  private async runTurn(active: ActiveTurn, runtime: NativeCodexSessionRuntime, message: string): Promise<void> {
    const resumeThreadId = this.sdkSessionId?.slice(SDK_ID_PREFIX.length);
    let failure = resumeThreadId !== undefined
      ? 'Native Codex could not resume its saved thread.'
      : 'Native Codex could not open a read-only thread.';
    try {
      if (resumeThreadId !== undefined && !isPilotThreadId(resumeThreadId)) {
        active.events.enqueue({ type: 'error', message: 'Native Codex saved thread ID is invalid.' });
        return;
      }
      const handle = await runtime({
        resumeThreadId,
        workspaceRootPath: this.config.workspace.rootPath,
        workingDirectory: this.config.session?.workingDirectory,
      });
      active.handle = handle;
      if (active.stopped) return;
      if (!isPilotThreadId(handle.threadId) || (resumeThreadId !== undefined && handle.threadId !== resumeThreadId)) {
        active.events.enqueue({ type: 'error', message: failure });
        return;
      }
      if (active.stopped) return;
      failure = 'Native Codex turn failed.';
      const result = await handle.run(message, event => {
        if (!active.events.isComplete) active.events.enqueue(event);
      });
      // An idle thread ID alone is not enough: Codex may never create a rollout
      // when the first turn fails to start. Never poison a fresh chat's resume ID.
      if (!active.stopped && resumeThreadId === undefined && result.status === 'completed') {
        this.sdkSessionId = `${SDK_ID_PREFIX}${handle.threadId}`;
        this.config.onSdkSessionIdUpdate?.(this.sdkSessionId);
      }
      if (!active.stopped && result.status === 'failed') {
        active.events.enqueue({ type: 'error', message: result.reason === 'deadline' ? 'Native Codex turn timed out.' : failure });
      } else if (!active.stopped && result.status === 'interrupted') {
        active.events.enqueue({ type: 'error', message: 'Native Codex turn was interrupted.' });
      }
    } catch (error) {
      // Never reflect raw runtime errors (which can contain profile paths or credentials).
      if (!active.stopped) {
        active.events.enqueue({ type: 'error', message: error instanceof NativeCodexWorkspaceUnavailableError
          ? 'Native Codex is not available for this workspace.'
          : active.handle ? failure : describeOpenFailure(failure, error) });
      }
    } finally {
      this.closeHandle(active);
      this.active = undefined;
      this.complete(active);
    }
  }

  private closeHandle(active: ActiveTurn): void {
    const handle = active.handle;
    active.handle = undefined;
    try { handle?.close(); }
    catch { /* A host cleanup failure must not leak diagnostics or strand the Craft stream. */ }
  }

  private complete(active: ActiveTurn): void {
    if (!active.events.isComplete) {
      active.events.enqueue({ type: 'complete' });
      active.events.complete();
    }
  }

  stopTurn(): boolean {
    const active = this.active;
    if (!active) return false;
    if (active.stopped) return true;
    active.stopped = true;
    try {
      if (active.handle?.interrupt()) return true;
    } catch { /* Fall back to hard close, without surfacing runtime details. */ }
    this.forceAbort();
    return true;
  }

  async abort(_reason?: string): Promise<void> {
    this.stopTurn();
  }

  forceAbort(_reason?: AbortReason): void {
    const active = this.active;
    if (!active) return;
    active.stopped = true;
    this.closeHandle(active);
    this.complete(active);
    // Keep the slot until the pending opener/run unwinds; a late handle is closed unused.
  }

  isProcessing(): boolean {
    return this.active !== undefined;
  }

  override destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.forceAbort();
    super.destroy();
  }

  // Sources, approval requests and auxiliary queries are not wired to the pilot.
  override async setSourceServers(
    _mcpServers: Record<string, SdkMcpServerConfig>, _apiServers: Record<string, unknown>, _intendedSlugs?: string[],
  ): Promise<void> {}

  respondToPermission(_requestId: string, _allowed: boolean, _alwaysAllow?: boolean): void {}

  async runMiniCompletion(_prompt: string): Promise<null> { return null; }
  async queryLlm(_request: LLMQueryRequest): Promise<LLMQueryResult> {
    throw new Error('Native Codex does not support standalone LLM queries.');
  }
}
