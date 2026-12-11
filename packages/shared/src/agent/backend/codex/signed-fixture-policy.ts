import { isDeepStrictEqual } from 'node:util';
import type { CodexAppServerClient } from './app-server-client';
import { isPilotThreadId, PILOT_CWD, PILOT_DISABLED_FEATURES, PILOT_MODEL_URL } from './read-only-turn-protocol';

export const SIGNED_FIXTURE_PROFILE = 'craft_fixture';
export const SIGNED_FIXTURE_CODEX = '/runtime/codex';
export const SIGNED_FIXTURE_CONFIG_PATH = '/profile/config.toml';
const CHATGPT_PROBE_URL = 'http://127.0.0.1:1/backend-api';
const DISABLED_FEATURES = [...PILOT_DISABLED_FEATURES, 'remote_control', 'tool_suggest'];
const FILESYSTEM = { ':minimal': 'read', [PILOT_CWD]: 'read', [SIGNED_FIXTURE_CODEX]: 'read' };
const NETWORK = { enabled: false };
const SETTINGS = {
  default_permissions: SIGNED_FIXTURE_PROFILE,
  approval_policy: 'never',
  web_search: 'disabled',
  allow_login_shell: false,
  cli_auth_credentials_store: 'file',
  forced_login_method: 'chatgpt',
  openai_base_url: PILOT_MODEL_URL,
  chatgpt_base_url: CHATGPT_PROBE_URL,
  include_apps_instructions: false,
  mcp_servers: {},
};
const ANALYTICS = { enabled: false };
const AGENTS = { enabled: true, max_concurrent_threads_per_session: 2, max_depth: 1 };
// PATH is needed for Codex to find the inner bwrap; the outer namespace supplies a clean environment.
const SHELL_ENVIRONMENT_POLICY = { inherit: 'core' };
const FEATURES = Object.fromEntries(DISABLED_FEATURES.map(key => [key, false]));
const PROFILE = { filesystem: FILESYSTEM, network: NETWORK };

function tomlEntries(object: Record<string, unknown>): string {
  // Only fixed primitives and an empty inline table enter these sections.
  return Object.entries(object).map(([key, value]) => `${JSON.stringify(key)} = ${JSON.stringify(value)}`).join('\n');
}

export const SIGNED_FIXTURE_CONFIG = [
  tomlEntries(SETTINGS),
  `[analytics]\n${tomlEntries(ANALYTICS)}`,
  `[agents]\n${tomlEntries(AGENTS)}`,
  `[shell_environment_policy]\n${tomlEntries(SHELL_ENVIRONMENT_POLICY)}`,
  `[features]\n${tomlEntries(FEATURES)}`,
  `[permissions.${SIGNED_FIXTURE_PROFILE}.filesystem]\n${tomlEntries(FILESYSTEM)}`,
  `[permissions.${SIGNED_FIXTURE_PROFILE}.network]\n${tomlEntries(NETWORK)}\n`,
].join('\n');

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function includes(value: unknown, fields: Record<string, unknown>): boolean {
  const record = object(value);
  return !!record && Object.entries(fields).every(([key, entry]) => isDeepStrictEqual(record[key], entry));
}

function withoutNulls(value: unknown): unknown {
  const record = object(value);
  return record && Object.fromEntries(Object.entries(record).filter(([, entry]) => entry !== null));
}

/** Pinned 0.175.0 wire contract. This attests only an idle, disposable root; it never starts a turn. */
export async function attestSignedFixtureRoot(client: Pick<CodexAppServerClient, 'request'>): Promise<void> {
  const response = object(await client.request('config/read', { cwd: PILOT_CWD, includeLayers: true }));
  const config = object(response?.config);
  const layers = response?.layers;
  const layer = Array.isArray(layers) ? object(layers[0]) : undefined;
  const system = Array.isArray(layers) ? object(layers[1]) : undefined;
  const permissions = object(config?.permissions);
  const profile = object(permissions?.[SIGNED_FIXTURE_PROFILE]);
  if (!Array.isArray(layers) || layers.length !== 2 ||
      !includes(layer?.name, { type: 'user', file: SIGNED_FIXTURE_CONFIG_PATH, profile: null }) ||
      !includes(system?.name, { type: 'system', file: '/etc/codex/config.toml' }) ||
      !isDeepStrictEqual(system?.config, {}) ||
      !isDeepStrictEqual(layer?.config, {
        ...SETTINGS, analytics: ANALYTICS, agents: AGENTS, shell_environment_policy: SHELL_ENVIRONMENT_POLICY,
        features: FEATURES, permissions: { [SIGNED_FIXTURE_PROFILE]: PROFILE },
      }) ||
      !includes(config, { ...SETTINGS, sandbox_mode: null, plugins: {}, model_providers: {}, profiles: {} }) ||
      !includes(config?.analytics, ANALYTICS) || !includes(config?.agents, AGENTS) ||
      !includes(config?.shell_environment_policy, SHELL_ENVIRONMENT_POLICY) || !includes(config?.features, FEATURES) ||
      !isDeepStrictEqual(Object.keys(permissions ?? {}), [SIGNED_FIXTURE_PROFILE]) ||
      !isDeepStrictEqual(withoutNulls(profile), { filesystem: profile?.filesystem, network: profile?.network }) ||
      !isDeepStrictEqual(withoutNulls(profile?.filesystem), FILESYSTEM) ||
      !isDeepStrictEqual(withoutNulls(profile?.network), NETWORK)) {
    throw new Error('Unexpected Codex signed fixture configuration');
  }

  const roots = [PILOT_CWD];
  const result = object(await client.request('thread/start', {
    cwd: PILOT_CWD, runtimeWorkspaceRoots: roots, permissions: SIGNED_FIXTURE_PROFILE,
    approvalPolicy: 'never', ephemeral: true,
  }));
  const thread = object(result?.thread);
  const threadId = thread?.id;
  if (!isPilotThreadId(threadId) || !includes(thread, {
    sessionId: threadId, status: { type: 'idle' }, ephemeral: true, cwd: PILOT_CWD, cliVersion: '0.175.0',
    parentThreadId: null, attachedToThreadId: null, forkedFromId: null, projectId: null, path: null,
    canAcceptDirectInput: true, modelProvider: 'openai', turns: [],
    environments: [{ environmentId: 'local', cwd: PILOT_CWD, runtimeWorkspaceRoots: roots }],
  }) || !includes(result, {
    approvalPolicy: 'never', approvalsReviewer: 'user', cwd: PILOT_CWD, runtimeWorkspaceRoots: roots,
    instructionSources: [], modelProvider: 'openai', disabledPluginIds: [],
    activePermissionProfile: { id: SIGNED_FIXTURE_PROFILE, extends: null },
    sandbox: { type: 'readOnly', networkAccess: false },
  })) {
    throw new Error('Unexpected Codex signed fixture root policy');
  }

  const inventory = await client.request('mcpServerStatus/list', { threadId, detail: 'toolsAndAuthOnly' });
  if (!includes(inventory, { data: [], nextCursor: null })) throw new Error('Unexpected Codex signed fixture MCP inventory');
}
