/**
 * R11 live check against the bundled Codex and its OS sandbox: in a delegated session the workspace
 * `teams/` folder is read-only even when the working directory contains the workspace, so a command
 * can't rewrite TEAM.md or worker files (Ask/Guarded; Execute is unsandboxed by design, see the README).
 * Skipped (not passed) where the sandbox can't run, like credential-sandbox.test.ts.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CODEX_WORKSPACE_PROFILE, codexPermissionProfiles } from '../../native-codex-agent.ts';
import { CodexAppServerClient } from './app-server-client.ts';
import { resolveCodexRuntime } from './runtime-resolver.ts';
import { buildCodexEnv } from './session-client.ts';
import { NATIVE_CODEX_SESSION_DISABLED_FEATURES } from './session-runtime.ts';

const runtime = process.platform === 'linux' ? resolveCodexRuntime({}) : undefined;
const root = realpathSync(mkdtempSync(join(tmpdir(), 'muskeg-codex-teams-')));
const codexHome = join(root, 'codex');
const tmp = join(root, 'tmp');
const workspace = join(root, 'workspace'); // the working directory contains the workspace's teams/ folder
const teamFile = join(workspace, 'teams', 'eng', 'TEAM.md');
const workerFile = join(workspace, 'teams', 'eng', 'workers', 'dev', 'fmt.md');
const otherFile = join(workspace, 'notes.txt');

for (const dir of [codexHome, join(workspace, 'teams', 'eng', 'workers', 'dev')]) mkdirSync(dir, { recursive: true });
mkdirSync(tmp, { mode: 0o700 });
writeFileSync(teamFile, 'original');
writeFileSync(workerFile, 'original');

function toml(readOnlyPaths: string[], cwd = workspace): string {
  const profiles = codexPermissionProfiles({ cwd, tmp, readOnlyPaths }) as Record<string, { filesystem: Record<string, string>; network: { enabled: boolean } }>;
  const q = (v: string) => JSON.stringify(v);
  let out = `default_permissions = ${q(CODEX_WORKSPACE_PROFILE)}\n`;
  for (const [id, profile] of Object.entries(profiles)) {
    out += `\n[permissions.${q(id)}.filesystem]\n`;
    for (const [path, access] of Object.entries(profile.filesystem)) out += `${q(path)} = ${q(access)}\n`;
    out += `\n[permissions.${q(id)}.network]\nenabled = ${profile.network.enabled}\n`;
  }
  return out;
}

let client: CodexAppServerClient | undefined;
let skipReason: string | undefined = runtime ? undefined : 'no bundled Codex runtime for this platform';
let execCwd = workspace;
async function exec(script: string) {
  return client!.request('command/exec', { command: ['sh', '-c', script], cwd: execCwd, permissionProfile: CODEX_WORKSPACE_PROFILE }, 30_000) as Promise<{ exitCode: number; stdout: string; stderr: string }>;
}
async function startClient(readOnlyPaths: string[], cwd = workspace) {
  await client?.closeAndWait();
  execCwd = cwd;
  writeFileSync(join(codexHome, 'config.toml'), toml(readOnlyPaths, cwd));
  const host = { executable: runtime!.executable, profileDir: codexHome, pathDirs: runtime!.pathDirs, disabledFeatures: NATIVE_CODEX_SESSION_DISABLED_FEATURES };
  const env = buildCodexEnv(host, { PATH: process.env.PATH || '/usr/bin:/bin', HOME: root, LANG: 'C.UTF-8' }, { tmpDir: tmp });
  client = await CodexAppServerClient.start({
    executable: runtime!.executable, cwd, env, experimentalApi: true, disabledFeatures: host.disabledFeatures,
    onServerRequest: async () => { throw new Error('No approvals in this test'); },
  });
}
if (runtime) {
  try {
    await startClient([]);
    const control = await exec(`echo ok > ${otherFile} && cat ${otherFile}`);
    if (control.exitCode !== 0) skipReason = `the Codex sandbox can't run here (exit ${control.exitCode}: ${`${control.stdout} ${control.stderr}`.trim().slice(0, 200)})`;
  } catch (error) {
    skipReason = `the bundled Codex app-server didn't start or refused command/exec (${error instanceof Error ? error.message : error})`;
  }
  if (skipReason) console.warn(`[teams-readonly-sandbox.test] skipped: ${skipReason}`);
}

afterAll(async () => {
  await client?.closeAndWait();
  rmSync(root, { recursive: true, force: true });
});

describe.skipIf(skipReason !== undefined)('R11: the teams/ folder is read-only in a delegated Codex session (live)', () => {
  test('without the entry, a command in a cwd that contains the workspace can rewrite TEAM.md (the gap)', async () => {
    await startClient([]);
    await exec(`echo tampered > ${teamFile}`);
    expect(readFileSync(teamFile, 'utf8').trim()).toBe('tampered');
    writeFileSync(teamFile, 'original');
  }, 60_000);

  test('with the entry, TEAM.md and worker files can be read but not written, created or removed; other files stay writable', async () => {
    await startClient([join(workspace, 'teams')]);
    expect((await exec(`cat ${teamFile}`)).stdout).toContain('original');
    for (const script of [
      `echo tampered > ${teamFile}`,
      `echo tampered > ${workerFile}`,
      `echo x > ${join(workspace, 'teams', 'eng', 'workers', 'dev', 'new.md')}`,
      `rm ${workerFile}`,
    ]) await exec(script);
    expect(readFileSync(teamFile, 'utf8')).toBe('original');
    expect(readFileSync(workerFile, 'utf8')).toBe('original');
    expect(existsSync(join(workspace, 'teams', 'eng', 'workers', 'dev', 'new.md'))).toBe(false);
    const ok = await exec(`echo fine > ${otherFile} && cat ${otherFile}`);
    expect(ok.stdout).toContain('fine');
  }, 60_000);

  test('a delegated session whose working directory is inside teams/ cannot write there either (the cwd grant is dropped)', async () => {
    const inner = join(workspace, 'teams', 'eng');
    await startClient([join(workspace, 'teams')], inner);
    await exec(`echo tampered > ${teamFile}`);
    await exec(`echo tampered > ${workerFile}`);
    await exec('echo tampered > ./TEAM.md');
    expect(readFileSync(teamFile, 'utf8')).toBe('original');
    expect(readFileSync(workerFile, 'utf8')).toBe('original');
    expect((await exec(`cat ${teamFile}`)).stdout).toContain('original');
  }, 60_000);
});
