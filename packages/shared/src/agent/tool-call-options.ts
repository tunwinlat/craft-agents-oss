/**
 * Per-call options for session-scoped tools (#29): the call's abort signal and a progress sink.
 *
 * Session tool contexts are built once per session and shared by every call, so a call's signal and
 * progress go to the handler as its third argument (`SessionToolCallOptions`), never on the context.
 *
 * Progress goes two ways:
 * - to the session (SessionScopedToolCallbacks.onToolProgress), which forwards it to the UI as a
 *   `task_progress` event with a `message`, keyed by the call's tool use id;
 * - on Claude, also as an MCP `notifications/progress` for the call's progressToken. The CLI does not
 *   pass its text on to the SDK stream, but every notification resets its per-call idle watchdog.
 */

import type { SessionToolCallOptions } from '@craft-agent/session-tools-core';
import { getSessionScopedToolCallbacks } from './session-scoped-tool-callback-registry.ts';

/** At most one progress update per tool call in this interval (the media client polls every 5 s). */
export const TOOL_PROGRESS_MIN_INTERVAL_MS = 2_000;

/** Progress of a running session tool call, for the session layer. */
export interface ToolProgressUpdate {
  /** The tool use id the UI knows the call by. */
  toolUseId: string;
  message: string;
  /** Seconds since the call started. */
  elapsedSeconds: number;
}

export interface ToolProgressReporterOptions {
  sessionId: string;
  /** The tool use id of the call; without one, nothing reaches the session (no row to update). */
  toolUseId?: string;
  /** Stop reporting once the call is cancelled. */
  signal?: AbortSignal;
  /** Extra sink (Claude: MCP notifications/progress). `count` rises by one per update sent. */
  notify?: (message: string, count: number) => void;
  minIntervalMs?: number;
  now?: () => number;
}

/**
 * A throttled progress sink for one tool call: the first update at once, then at most one per
 * `minIntervalMs`; repeats of the last text and updates after cancellation are dropped. A sink that
 * throws never fails the tool.
 */
export function createToolProgressReporter(options: ToolProgressReporterOptions): ((message: string) => void) | undefined {
  const { sessionId, toolUseId, signal, notify } = options;
  if (!toolUseId && !notify) return undefined;
  const now = options.now ?? Date.now;
  const minInterval = options.minIntervalMs ?? TOOL_PROGRESS_MIN_INTERVAL_MS;
  const startedAt = now();
  let lastAt = -Infinity;
  let lastMessage: string | undefined;
  let count = 0;
  return (message: string) => {
    if (signal?.aborted || typeof message !== 'string' || !message) return;
    const at = now();
    if (message === lastMessage || at - lastAt < minInterval) return;
    lastAt = at;
    lastMessage = message;
    count++;
    try { notify?.(message, count); } catch { /* best-effort */ }
    if (!toolUseId) return;
    try {
      getSessionScopedToolCallbacks(sessionId)?.onToolProgress?.({
        toolUseId,
        message,
        elapsedSeconds: Math.max(0, Math.floor((at - startedAt) / 1000)),
      });
    } catch { /* best-effort */ }
  };
}

/** The parts of the MCP SDK's RequestHandlerExtra a Claude SDK tool handler gets that we use. */
interface ClaudeToolExtra {
  signal?: unknown;
  _meta?: Record<string, unknown>;
  sendNotification?: (notification: { method: string; params: Record<string, unknown> }) => Promise<void>;
}

/** Claude Code puts the tool_use id of an MCP call in the request's `_meta`. */
export const CLAUDE_TOOL_USE_ID_META = 'claudecode/toolUseId';

/**
 * Call options from the Claude Agent SDK's second tool-handler argument (`extra`).
 *
 * The CLI calls an in-process MCP tool with the tool use's abort signal (verified in the 0.3.321
 * CLI: `callTool(..., { signal, onprogress })`): a Stop interrupts the turn, which aborts the call,
 * the MCP client sends `notifications/cancelled`, and the SDK's server aborts `extra.signal`.
 */
export function claudeToolCallOptions(sessionId: string, extra: unknown): SessionToolCallOptions {
  const e = (extra && typeof extra === 'object' ? extra : {}) as ClaudeToolExtra;
  const signal = e.signal instanceof AbortSignal ? e.signal : undefined;
  const meta = e._meta && typeof e._meta === 'object' ? e._meta : undefined;
  const rawToolUseId = meta?.[CLAUDE_TOOL_USE_ID_META];
  const toolUseId = typeof rawToolUseId === 'string' && rawToolUseId ? rawToolUseId : undefined;
  const progressToken = meta?.progressToken;
  const send = e.sendNotification;
  const notify = (typeof progressToken === 'string' || typeof progressToken === 'number') && typeof send === 'function'
    ? (message: string, count: number) => {
        void Promise.resolve()
          .then(() => send.call(e, { method: 'notifications/progress', params: { progressToken, progress: count, message } }))
          .catch(() => { /* the call may have ended meanwhile */ });
      }
    : undefined;
  const onProgress = createToolProgressReporter({ sessionId, toolUseId, signal, notify });
  return { ...(signal && { signal }), ...(onProgress && { onProgress }) };
}
