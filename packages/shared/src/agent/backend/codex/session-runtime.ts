import { isAbsolute } from 'node:path';

/**
 * Host-supplied configuration for full Native Codex sessions. The server configures this once
 * at startup; each Craft session then runs its own long-lived `codex app-server` against the
 * signed-in profile (CODEX_HOME), in the session's real working directory.
 */
export interface NativeCodexHost {
  /** Absolute path to the bundled `codex` executable. */
  executable: string;
  /** The isolated, signed-in Codex profile (CODEX_HOME). */
  profileDir: string;
  /** Extra PATH entries placed first (bundled helpers such as codex-code-mode-host, rg). */
  pathDirs: readonly string[];
  /** Features turned off for session app-servers (plugins/apps that would sync into the profile). */
  disabledFeatures: readonly string[];
  /** Features turned on for session app-servers. */
  enabledFeatures?: readonly string[];
}

/** Features Craft provides itself (sources, browser) or that mutate the shared profile. */
export const NATIVE_CODEX_SESSION_DISABLED_FEATURES: readonly string[] = [
  'apps', 'plugins', 'remote_plugin', 'browser_use', 'computer_use',
];

/** Craft's tool list changes mid-thread (sources toggled): let Codex re-list MCP tools. */
export const NATIVE_CODEX_SESSION_ENABLED_FEATURES: readonly string[] = ['mcp_tool_list_changed'];

let host: NativeCodexHost | undefined;

export function setNativeCodexHost(next: NativeCodexHost | undefined): void {
  if (next && (!isAbsolute(next.executable) || !isAbsolute(next.profileDir) || !next.pathDirs.every(dir => isAbsolute(dir)))) {
    throw new Error('Native Codex host paths must be absolute.');
  }
  host = next;
}

export function getNativeCodexHost(): NativeCodexHost | undefined {
  return host;
}

/** Whether the host configured full Native Codex sessions, without probing the account. */
export function isNativeCodexRuntimeConfigured(): boolean {
  return host !== undefined;
}

/**
 * Codex's built-in sub-agents (the spawn/wait/close agent tools) are two feature flags in the bundled
 * Codex 0.177.1: `multi_agent` (deprecated, on by default) and `multi_agent_v2` (stable, off by
 * default). Team worker sessions run with both off (`--disable`), so a worker is a leaf (R5). Checked
 * against the bundled binary: `codex --disable multi_agent --disable multi_agent_v2 features list`
 * reports both false.
 */
export const NATIVE_CODEX_WORKER_DISABLED_FEATURES: readonly string[] = ['multi_agent', 'multi_agent_v2'];

/** The host a session's app-server starts with: a worker session also runs with sub-agents off. */
export function nativeCodexSessionHost(
  host: NativeCodexHost,
  opts: { worker?: boolean; extraDisabled?: readonly string[] } = {},
): NativeCodexHost {
  const extra = [...(opts.extraDisabled ?? []), ...(opts.worker ? NATIVE_CODEX_WORKER_DISABLED_FEATURES : [])];
  if (extra.length === 0) return host;
  const disabledFeatures = [...new Set([...host.disabledFeatures, ...extra])];
  // A worker never gets a sub-agent flag back from the enabled list
  const enabledFeatures = opts.worker
    ? host.enabledFeatures?.filter(feature => !NATIVE_CODEX_WORKER_DISABLED_FEATURES.includes(feature))
    : host.enabledFeatures;
  return { ...host, disabledFeatures, ...(enabledFeatures ? { enabledFeatures } : {}) };
}

/**
 * Whether Native Codex can run a worker task: sub-agents must be turnable off for the session. They
 * can (see NATIVE_CODEX_WORKER_DISABLED_FEATURES) when the host runtime is configured; the session
 * manager refuses a worker task on Native Codex otherwise.
 */
export function nativeCodexSupportsWorkerSessions(): { ok: true } | { ok: false; reason: string } {
  if (!host) return { ok: false, reason: 'Native Codex is not configured on this host, so it cannot run worker tasks.' };
  if (NATIVE_CODEX_WORKER_DISABLED_FEATURES.length === 0) {
    return { ok: false, reason: "Native Codex's built-in sub-agents can't be turned off, so it cannot run worker tasks (workers never delegate)." };
  }
  return { ok: true };
}
