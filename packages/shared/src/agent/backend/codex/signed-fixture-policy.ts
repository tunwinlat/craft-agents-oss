import { isDeepStrictEqual } from 'node:util';
import type { CodexAppServerClient } from './app-server-client';
import { isPilotThreadId, PILOT_CWD, PILOT_DISABLED_FEATURES, PILOT_MODEL_URL } from './read-only-turn-protocol';

export const SIGNED_FIXTURE_PROFILE = 'craft_fixture';
export const SIGNED_FIXTURE_CODEX = '/runtime/codex';
export const SIGNED_FIXTURE_CONFIG_PATH = '/profile/config.toml';
const CHATGPT_PROBE_URL = 'http://127.0.0.1:1/backend-api';
const DISABLED_FEATURES = [...PILOT_DISABLED_FEATURES, 'remote_control', 'tool_suggest'];
/**
 * The unsandboxed login/account client shares the operator profile with signed turns. Keep it
 * from syncing plugins/apps/memories into the profile, which the turn preflight rejects.
 */
export const OPERATOR_PROFILE_DISABLED_FEATURES: readonly string[] = DISABLED_FEATURES;
const FILESYSTEM = { ':minimal': 'read', [PILOT_CWD]: 'read', [SIGNED_FIXTURE_CODEX]: 'read' };
const NETWORK = { enabled: false };
const OFFLINE_ENDPOINTS = { openai_base_url: PILOT_MODEL_URL, chatgpt_base_url: CHATGPT_PROBE_URL };
// Leave openai_base_url unset: the official provider selects its auth-specific endpoint.
const SIGNED_ENDPOINTS = { chatgpt_base_url: 'https://chatgpt.com/backend-api/' };
const SETTINGS = {
  default_permissions: SIGNED_FIXTURE_PROFILE,
  approval_policy: 'never',
  web_search: 'disabled',
  allow_login_shell: false,
  cli_auth_credentials_store: 'file',
  forced_login_method: 'chatgpt',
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

function configToml(endpoints: typeof OFFLINE_ENDPOINTS | typeof SIGNED_ENDPOINTS): string {
  return [
    tomlEntries({ ...SETTINGS, ...endpoints }),
    `[analytics]\n${tomlEntries(ANALYTICS)}`,
    `[agents]\n${tomlEntries(AGENTS)}`,
    `[shell_environment_policy]\n${tomlEntries(SHELL_ENVIRONMENT_POLICY)}`,
    `[features]\n${tomlEntries(FEATURES)}`,
    `[permissions.${SIGNED_FIXTURE_PROFILE}.filesystem]\n${tomlEntries(FILESYSTEM)}`,
    `[permissions.${SIGNED_FIXTURE_PROFILE}.network]\n${tomlEntries(NETWORK)}\n`,
  ].join('\n');
}

export const SIGNED_FIXTURE_CONFIG = configToml(OFFLINE_ENDPOINTS);
export const SIGNED_PILOT_CONFIG = configToml(SIGNED_ENDPOINTS);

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

/** Pinned 0.175.0 wire contract. Attest the config and an idle root before allowing any turn. */
async function attestRoot(
  client: Pick<CodexAppServerClient, 'request'>, kind: 'preflight' | 'pilot', resumeThreadId?: string,
): Promise<string> {
  if (resumeThreadId !== undefined && !isPilotThreadId(resumeThreadId)) throw new Error('Invalid Codex thread ID');
  const ephemeral = kind === 'preflight';
  const settings = { ...SETTINGS, ...(ephemeral ? OFFLINE_ENDPOINTS : SIGNED_ENDPOINTS) };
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
        ...settings, analytics: ANALYTICS, agents: AGENTS, shell_environment_policy: SHELL_ENVIRONMENT_POLICY,
        features: FEATURES, permissions: { [SIGNED_FIXTURE_PROFILE]: PROFILE },
      }) ||
      !includes(config, { openai_base_url: null, ...settings, sandbox_mode: null, plugins: {}, model_providers: {}, profiles: {} }) ||
      !includes(config?.analytics, ANALYTICS) || !includes(config?.agents, AGENTS) ||
      !includes(config?.shell_environment_policy, SHELL_ENVIRONMENT_POLICY) || !includes(config?.features, FEATURES) ||
      !isDeepStrictEqual(Object.keys(permissions ?? {}), [SIGNED_FIXTURE_PROFILE]) ||
      !isDeepStrictEqual(withoutNulls(profile), { filesystem: profile?.filesystem, network: profile?.network }) ||
      !isDeepStrictEqual(withoutNulls(profile?.filesystem), FILESYSTEM) ||
      !isDeepStrictEqual(withoutNulls(profile?.network), NETWORK)) {
    throw new Error('Unexpected Codex signed fixture configuration');
  }

  const roots = [PILOT_CWD];
  const policy = {
    cwd: PILOT_CWD, runtimeWorkspaceRoots: roots, permissions: SIGNED_FIXTURE_PROFILE, approvalPolicy: 'never',
  };
  const result = object(await (resumeThreadId === undefined
    ? client.request('thread/start', { ...policy, ephemeral })
    : client.request('thread/resume', { ...policy, threadId: resumeThreadId, excludeTurns: true })));
  const thread = object(result?.thread);
  const threadId = thread?.id;
  // A fresh durable thread need not have materialized a rollout yet; a loaded resume must.
  const path = thread?.path;
  const rollout = typeof path === 'string' && /^\/profile\/sessions\/\d{4}\/\d{2}\/\d{2}\/rollout-[^/]+\.jsonl$/.test(path) &&
    path.endsWith(`-${threadId}.jsonl`);
  if (!isPilotThreadId(threadId) || (resumeThreadId !== undefined && threadId !== resumeThreadId) ||
      (ephemeral ? path !== null : !rollout && (resumeThreadId !== undefined || path !== null)) || !includes(thread, {
    sessionId: threadId, status: { type: 'idle' }, ephemeral, cwd: PILOT_CWD, cliVersion: '0.175.0',
    parentThreadId: null, attachedToThreadId: null, forkedFromId: null, projectId: null,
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
  return threadId;
}

/** The offline preflight accepts only an ephemeral root and never starts a turn. */
export async function attestSignedFixtureRoot(client: Pick<CodexAppServerClient, 'request'>): Promise<void> {
  await attestRoot(client, 'preflight');
}

export function attestSignedPilotRoot(client: Pick<CodexAppServerClient, 'request'>, resumeThreadId?: string): Promise<string> {
  return attestRoot(client, 'pilot', resumeThreadId);
}
