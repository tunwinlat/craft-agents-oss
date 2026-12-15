/**
 * #20 live check against the bundled Codex app-server and its Linux sandbox (bubblewrap): commands
 * Codex runs in Explore and Ask/Guarded can't read the ChatGPT credential (`auth.json`) or Craft's
 * secrets, and `CODEX_HOME` isn't in their environment.
 *
 * Only temp dirs: a throwaway Craft config dir and CODEX_HOME with a dummy `auth.json`, a temp HOME,
 * no sign-in and no model. The permission profiles are the ones Craft generates
 * (`codexPermissionProfiles` with `getProtectedReadPaths`). Codex's `command/exec` runs a command under a
 * named profile, which it reads from `config.toml`; thread starts get the same profiles as thread
 * config, as `NativeCodexAgent` sends them.
 *
 * Skips when the platform's Codex package isn't installed, or when the sandbox can't run here (no
 * unprivileged user namespaces): then even the readable control fails.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getProtectedReadPaths } from '../../core/protected-paths.ts';
import {
  CODEX_EXPLORE_PROFILE,
  CODEX_FULL_ACCESS_PROFILE,
  CODEX_WORKSPACE_PROFILE,
  codexPermissionProfiles,
  codexPolicy,
  desktopCredentialDenyPaths,
  serviceSocketDenyPaths,
  X11_SOCKET_DIR,
} from '../../native-codex-agent.ts';
import { CodexAppServerClient } from './app-server-client.ts';
import { resolveCodexRuntime } from './runtime-resolver.ts';
import { buildCodexEnv, NATIVE_CODEX_THREAD_CONFIG } from './session-client.ts';
import { NATIVE_CODEX_SESSION_DISABLED_FEATURES } from './session-runtime.ts';

const SECRET = 'dummy-refresh-token-for-tests';
const runtime = process.platform === 'linux' ? resolveCodexRuntime({}) : undefined;

const root = realpathSync(mkdtempSync(join(tmpdir(), 'craft-codex-sandbox-')));
const configDir = join(root, 'config');
const codexHome = join(configDir, 'codex');
const sessionDir = join(configDir, 'workspaces', 'ws', 'sessions', 's1');
const plans = join(sessionDir, 'plans');
const data = join(sessionDir, 'data');
const cwd = join(root, 'project');
const tmp = join(root, 'tmp');
const authJson = join(codexHome, 'auth.json');

for (const path of [codexHome, plans, data, cwd]) mkdirSync(path, { recursive: true });
mkdirSync(tmp, { mode: 0o700 });
writeFileSync(authJson, JSON.stringify({ tokens: { refresh_token: SECRET } }), { mode: 0o600 });
writeFileSync(join(configDir, 'credentials.enc'), SECRET);
writeFileSync(join(cwd, 'readme.txt'), 'readable-control');
symlinkSync(authJson, join(cwd, 'auth-link'));

const profiles = codexPermissionProfiles({
  cwd, plans, data, tmp,
  protectedPaths: getProtectedReadPaths({ configDir, codexHome }),
  serviceSockets: serviceSocketDenyPaths(),
  desktopSecrets: desktopCredentialDenyPaths(root, {}),
  x11Sockets: [X11_SOCKET_DIR],
});

/** The profiles as `config.toml` (paths as quoted keys); no shell_environment_policy here. */
function profilesToml(): string {
  const q = (value: string) => JSON.stringify(value);
  let toml = `default_permissions = ${q(CODEX_EXPLORE_PROFILE)}\n`;
  for (const [id, profile] of Object.entries(profiles) as Array<[string, { filesystem: Record<string, string>; network: { enabled: boolean } }]>) {
    toml += `\n[permissions.${q(id)}.filesystem]\n`;
    for (const [path, access] of Object.entries(profile.filesystem)) toml += `${q(path)} = ${q(access)}\n`;
    toml += `\n[permissions.${q(id)}.network]\nenabled = ${profile.network.enabled}\n`;
  }
  return toml;
}
writeFileSync(join(codexHome, 'config.toml'), profilesToml());

interface ExecResult { exitCode: number; stdout: string; stderr: string }

let client: CodexAppServerClient | undefined;
let sandboxWorks = false;
if (runtime) {
  const host = { executable: runtime.executable, profileDir: codexHome, pathDirs: runtime.pathDirs, disabledFeatures: NATIVE_CODEX_SESSION_DISABLED_FEATURES };
  // The production env builder, over a synthetic source env: never the developer's HOME or profile.
  const env = buildCodexEnv(host, { PATH: process.env.PATH || '/usr/bin:/bin', HOME: root, LANG: 'C.UTF-8' }, { tmpDir: tmp });
  try {
    client = await CodexAppServerClient.start({
      executable: runtime.executable, cwd, env, experimentalApi: true, disabledFeatures: host.disabledFeatures,
      onServerRequest: async () => { throw new Error('No approvals in this test'); },
    });
    const control = await exec(CODEX_EXPLORE_PROFILE, `cat ${join(cwd, 'readme.txt')}`);
    sandboxWorks = control.exitCode === 0 && control.stdout.includes('readable-control');
    if (!sandboxWorks) console.warn(`[credential-sandbox.test] skipped: the Codex sandbox can't run here (${control.stderr.trim().slice(0, 200)})`);
  } catch (error) {
    console.warn(`[credential-sandbox.test] skipped: the bundled Codex app-server didn't start (${error instanceof Error ? error.message : error})`);
  }
}

afterAll(async () => {
  await client?.closeAndWait();
  rmSync(root, { recursive: true, force: true });
});

function exec(permissionProfile: string, script: string): Promise<ExecResult> {
  return client!.request('command/exec', { command: ['sh', '-c', script], cwd, permissionProfile }, 30_000) as Promise<ExecResult>;
}

/** Start a thread with Craft's thread config for `mode`, run `command` with thread/shellCommand, return its output. */
async function threadShell(command: string, config: Record<string, unknown>, permissions: string): Promise<{ active: unknown; output: string }> {
  const started = await client!.request('thread/start', {
    cwd, approvalPolicy: 'untrusted', permissions, ephemeral: true, config,
  }, 60_000) as { thread: { id: string }; activePermissionProfile?: { id?: string } };
  const threadId = started.thread.id;
  const output = new Promise<string>((resolve) => {
    const off = client!.onNotification((method, params) => {
      const item = (params as { threadId?: string; item?: { type?: string; aggregatedOutput?: string } } | undefined);
      if (method === 'item/completed' && item?.threadId === threadId && item.item?.type === 'commandExecution') {
        off();
        resolve(item.item.aggregatedOutput ?? '');
      }
    });
  });
  await client!.request('thread/shellCommand', { threadId, command }, 30_000);
  return { active: started.activePermissionProfile?.id, output: await output };
}

const SECRET_READS: Record<string, string> = {
  'auth.json': `cat ${authJson}`,
  'auth.json through a symlink in cwd': `cat ${join(cwd, 'auth-link')}`,
  'auth.json through /proc/self/root': `cat /proc/self/root${authJson}`,
  'a copy of auth.json': `cp ${authJson} ${tmp}/copy && cat ${tmp}/copy`,
  'the profile dir listing': `ls -a ${codexHome}`,
  "Craft's credential store": `cat ${join(configDir, 'credentials.enc')}`,
};

describe.skipIf(!runtime)('#20 credential protection, live against the bundled Codex', () => {
  for (const mode of ['safe', 'ask', 'guarded'] as const) {
    const profile = codexPolicy(mode).permissions;
    test(`${mode} (${profile}): commands can't read auth.json or Craft's secrets; ordinary paths stay readable`, async () => {
      if (!sandboxWorks) return;
      for (const [what, script] of Object.entries(SECRET_READS)) {
        const result = await exec(profile, script);
        expect({ what, exitCode: result.exitCode }).not.toEqual({ what, exitCode: 0 });
        expect(`${result.stdout}${result.stderr}`).not.toContain(SECRET);
      }
      expect((await exec(profile, `cat ${join(cwd, 'readme.txt')}`)).stdout).toContain('readable-control');
      expect((await exec(profile, `ls ${plans} && echo listed`)).stdout).toContain('listed');
    }, 60_000);
  }

  test('Explore and Ask/Guarded use the two sandboxed profiles; Execute is the unsandboxed one', () => {
    expect([codexPolicy('safe').permissions, codexPolicy('ask').permissions, codexPolicy('guarded').permissions])
      .toEqual([CODEX_EXPLORE_PROFILE, CODEX_WORKSPACE_PROFILE, CODEX_WORKSPACE_PROFILE]);
    expect(codexPolicy('allow-all').permissions).toBe(CODEX_FULL_ACCESS_PROFILE);
  });

  test('known residual, by design: Execute (no sandbox) can read auth.json', async () => {
    if (!sandboxWorks) return;
    const result = await exec(CODEX_FULL_ACCESS_PROFILE, `cat ${authJson}`);
    expect(result.stdout).toContain(SECRET);
  }, 30_000);

  test("a thread started with Craft's config applies its profile, and CODEX_HOME is not in command envs", async () => {
    if (!sandboxWorks) return;
    const env = 'env | cut -d= -f1';
    for (const permissions of [CODEX_EXPLORE_PROFILE, CODEX_WORKSPACE_PROFILE]) {
      const craft = await threadShell(env, { ...NATIVE_CODEX_THREAD_CONFIG, default_permissions: permissions, permissions: profiles }, permissions);
      expect(craft.active).toBe(permissions);
      expect(craft.output.split('\n')).toContain('PATH');
      expect(craft.output.split('\n')).not.toContain('CODEX_HOME');
    }
    // Control: without shell_environment_policy.exclude the app-server's CODEX_HOME reaches commands.
    const bare = await threadShell(env, { default_permissions: CODEX_EXPLORE_PROFILE, permissions: profiles }, CODEX_EXPLORE_PROFILE);
    expect(bare.output.split('\n')).toContain('CODEX_HOME');
  }, 120_000);
});
