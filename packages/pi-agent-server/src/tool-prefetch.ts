/**
 * Approval-gated speculative prefetch for read-only proxy tools (call_llm).
 *
 * The Pi SDK runs an assistant message's tool calls one after another, so on `message_end` the
 * subprocess starts every prefetchable call early to keep them concurrent. Starting a call means
 * asking the main process to execute it, so each call must pass the pre-tool-use check (protected
 * reads, permission mode, Ask prompt, `modify` transforms, PreToolUse automation) BEFORE its
 * `tool_execute_request` is sent (#121).
 *
 * Flow per call:
 *   1. `start()` sends a pre-tool-use request for the call's validated arguments (all calls of the
 *      message at once; Ask prompts queue in the main process).
 *   2. Allowed/modified: the approved input is executed. Blocked: nothing is sent, and the block
 *      reason is what the model gets.
 *   3. `resolveApproval()` (called by the tool wrapper when the SDK reaches the call) waits on the
 *      same approval, so the call is never prompted twice and never runs without one.
 *   4. `consumeResult()` (called by the proxy tool's execute) hands over the in-flight result.
 */

export interface PrefetchToolResult {
  content: string;
  isError: boolean;
}

export interface PrefetchDecision {
  action: string;
  input?: Record<string, unknown>;
  reason?: string;
}

export type PrefetchApproval =
  | { approved: true; input: Record<string, unknown> }
  | { approved: false; reason: string };

export interface PrefetchCall {
  id?: string;
  name?: string;
  arguments?: unknown;
}

export interface ToolPrefetcherDeps {
  /** Send a pre-tool-use request and resolve with the main process's decision. */
  decide(toolName: string, input: Record<string, unknown>, toolCallId: string): Promise<PrefetchDecision>;
  /** Send a tool_execute_request with the approved args and resolve with the result. */
  execute(toolName: string, toolCallId: string, args: Record<string, unknown>): Promise<PrefetchToolResult>;
  /**
   * The arguments the SDK will pass to the tool for this call (schema-validated), or null when the
   * call must not be prefetched (invalid arguments: the SDK reports the error itself).
   */
  prepareArgs(call: PrefetchCall): Record<string, unknown> | null;
  /** Remove Craft-only UI metadata (`_intent`, `_displayName`) before execution. */
  strip(input: Record<string, unknown>): Record<string, unknown>;
  log?(message: string): void;
}

interface PrefetchEntry {
  toolName: string;
  /** Arguments sent for approval; the wrapper must be handed identical ones to reuse the entry. */
  requested: Record<string, unknown>;
  approval: Promise<PrefetchApproval>;
  /** Settles after the approval: the executed result, or the block reason as an error result. */
  result: Promise<PrefetchToolResult>;
}

/** Key-order independent JSON comparison of two argument objects. */
export function sameArguments(a: unknown, b: unknown): boolean {
  return canonical(a) === canonical(b);
}

function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, v) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const sorted: Record<string, unknown> = {};
      for (const k of Object.keys(v as Record<string, unknown>).sort()) sorted[k] = (v as Record<string, unknown>)[k];
      return sorted;
    }
    return v;
  });
}

export class ToolPrefetcher {
  private readonly entries = new Map<string, PrefetchEntry>();

  constructor(private readonly deps: ToolPrefetcherDeps) {}

  get size(): number {
    return this.entries.size;
  }

  has(toolCallId: string): boolean {
    return this.entries.has(toolCallId);
  }

  /**
   * Start the approval (and, once approved, the execution) of each call. Returns immediately; the
   * approvals run concurrently.
   */
  start(calls: readonly PrefetchCall[]): void {
    for (const call of calls) {
      const id = call.id;
      const name = call.name;
      if (!id || !name || this.entries.has(id)) continue;

      let requested: Record<string, unknown> | null;
      try {
        requested = this.deps.prepareArgs(call);
      } catch {
        requested = null;
      }
      if (!requested) {
        this.deps.log?.(`Prefetch skipped for ${name} (${id}): arguments did not validate`);
        continue;
      }

      const approval = this.deps.decide(name, requested, id).then(
        (decision): PrefetchApproval => {
          if (decision.action === 'block') {
            return { approved: false, reason: decision.reason || `Tool "${name}" is not allowed` };
          }
          return {
            approved: true,
            input: decision.action === 'modify' && decision.input ? decision.input : requested,
          };
        },
        (error): PrefetchApproval => ({
          approved: false,
          reason: error instanceof Error ? error.message : String(error),
        }),
      );

      const entry: PrefetchEntry = {
        toolName: name,
        requested,
        approval,
        result: approval.then(async (outcome): Promise<PrefetchToolResult> => {
          if (!outcome.approved) return { content: outcome.reason, isError: true };
          // Dropped (cleared, abandoned or already finished) while waiting: do not execute.
          if (this.entries.get(id) !== entry) return { content: 'Prefetch discarded', isError: true };
          try {
            return await this.deps.execute(name, id, this.deps.strip(outcome.input));
          } catch (error) {
            return { content: error instanceof Error ? error.message : String(error), isError: true };
          }
        }),
      };
      this.entries.set(id, entry);
    }
  }

  /**
   * Wrapper side. Returns the approval of a prefetched call, waiting on the in-flight one.
   * `undefined` means the call has no usable prefetch and the caller must run its own approval: no
   * entry, or the arguments the SDK passes differ from the ones that were approved. A blocked
   * call's entry is dropped here, so nothing lingers after a deny.
   */
  async resolveApproval(toolCallId: string, actualInput: Record<string, unknown>): Promise<PrefetchApproval | undefined> {
    const entry = this.entries.get(toolCallId);
    if (!entry) return undefined;

    if (!sameArguments(entry.requested, actualInput)) {
      this.deps.log?.(`Prefetch for ${entry.toolName} (${toolCallId}) discarded: executed arguments differ from the approved ones`);
      this.entries.delete(toolCallId);
      return undefined;
    }

    const outcome = await entry.approval;
    if (!outcome.approved) this.entries.delete(toolCallId);
    return outcome;
  }

  /**
   * Proxy-tool side. Takes (one-shot) the in-flight result of an approved prefetch. It only exists
   * for calls whose approval was awaited by `resolveApproval`; a blocked one yields its block
   * reason as an error result.
   */
  consumeResult(toolCallId: string): Promise<PrefetchToolResult> | undefined {
    const entry = this.entries.get(toolCallId);
    if (!entry) return undefined;
    this.entries.delete(toolCallId);
    return entry.result;
  }

  /** Drop one call's entry (tool finished or was never reached). */
  discard(toolCallId: string): void {
    this.entries.delete(toolCallId);
  }

  clear(): void {
    this.entries.clear();
  }
}

/**
 * The tool wrapper's approval step: reuse the prefetch's approval when the call has one (waiting on
 * it, never asking twice), else ask normally. Throws the block reason on a block, so the model gets
 * it as the tool's error.
 */
export async function approveToolInput(
  prefetcher: ToolPrefetcher,
  toolCallId: string,
  input: Record<string, unknown>,
  askNormally: () => Promise<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  const prefetched = await prefetcher.resolveApproval(toolCallId, input);
  if (!prefetched) return askNormally();
  if (!prefetched.approved) throw new Error(prefetched.reason);
  return prefetched.input;
}
