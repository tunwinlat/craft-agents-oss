/**
 * Session role: what part of a delegated line a session plays, as the permission gate and the
 * backend adapters need to know it (team workers, docs/design/team-workers.md R5, R7, R11).
 *
 * - `worker`: a worker task session. Leaf: no delegation, a small session-tool allowlist.
 * - `delegated`: a session in a delegated lineage (lead, member, anything they spawned), but not a worker.
 * - `user`: everything else (user-driven chats, including team chats the user drives).
 *
 * The session manager registers one resolver and answers live from session state. The gate falls
 * back to it when an adapter did not pass `sessionRole`, so a worker call from an adapter that
 * forgot the field still fails closed (R7). Without a resolver (unit tests, tools) every session is `user`.
 */

export type SessionRole = 'user' | 'delegated' | 'worker';

let resolver: ((sessionId: string) => SessionRole | undefined) | null = null;

/** Registered once by the session manager. Pass null to clear (tests). */
export function setSessionRoleResolver(fn: ((sessionId: string) => SessionRole | undefined) | null): void {
  resolver = fn;
}

/** The role of a session now; `user` when no resolver is registered or the session is unknown. */
export function resolveSessionRole(sessionId: string): SessionRole {
  try {
    return resolver?.(sessionId) ?? 'user';
  } catch {
    // A resolver that throws must not turn a worker into a user session
    return 'worker';
  }
}

/**
 * Session tools (bare names, without the `mcp__session__` prefix) a worker session may use.
 * Everything else under `mcp__session__*` is denied for workers by the gate, and has no callback
 * in a worker session (R7). Source tools (`mcp__<source>__*`) are governed by the mode and the
 * source ceiling, not by this list.
 */
export const WORKER_SESSION_TOOLS: readonly string[] = [
  'decide',
  'call_llm',
  'transform_data',
  'script_sandbox',
  'mermaid_validate',
  'render_template',
  'source_list_resources',
  'source_read_resource',
  'source_list_prompts',
  'source_get_prompt',
];

export function isWorkerSessionTool(bareName: string): boolean {
  return WORKER_SESSION_TOOLS.includes(bareName);
}

/** A worker's current content, as the Ask prompt of `update_worker` shows it as the "before" side. */
export interface WorkerSnapshot {
  name: string;
  scope: string;
  instructions: string;
  permissionMode: string;
  sources: string[];
  returns: string;
}

let workerLookup: ((sessionId: string, workerId: string) => WorkerSnapshot | null) | null = null;

/** Registered by the session manager: reads the caller's own worker file (R1, R9 apply there). */
export function setWorkerLookup(fn: ((sessionId: string, workerId: string) => WorkerSnapshot | null) | null): void {
  workerLookup = fn;
}

/** The current content of the worker `workerId` of the member behind `sessionId`, or null when unavailable. */
export function lookupWorkerForPrompt(sessionId: string, workerId: string): WorkerSnapshot | null {
  try {
    return workerLookup?.(sessionId, workerId) ?? null;
  } catch {
    return null;
  }
}
