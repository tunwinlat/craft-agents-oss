import type { CodexReadOnlyTurn } from './read-only-turn-protocol.ts';

export type NativeCodexSessionRuntime = (options: {
  resumeThreadId?: string;
  workspaceRootPath: string;
  workingDirectory?: string;
}) => Promise<CodexReadOnlyTurn>;

/** A safe error category for the host to signal that a workspace is not authorized. */
export class NativeCodexWorkspaceUnavailableError extends Error {}

let runtime: NativeCodexSessionRuntime | undefined;

/**
 * The host supplies a bounded read-only runtime. Workspace paths are context, not permission
 * grants or signed-pilot fixture paths. If a resume ID is given, open exactly that thread or fail.
 */
export function setNativeCodexSessionRuntime(openTurn: NativeCodexSessionRuntime | undefined): void {
  runtime = openTurn;
}

/** Whether the host injected an opener, without probing the workspace or account. */
export function isNativeCodexRuntimeConfigured(): boolean {
  return runtime !== undefined;
}

export function getNativeCodexSessionRuntime(): NativeCodexSessionRuntime | undefined {
  return runtime;
}
