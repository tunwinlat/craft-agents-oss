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
