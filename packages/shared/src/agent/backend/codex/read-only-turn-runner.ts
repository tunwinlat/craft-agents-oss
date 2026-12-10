import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdtemp, readFile, readdir, realpath, rmdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { CodexAppServerClient } from './app-server-client';
import {
  isPilotThreadId, openReadOnlyThread, PILOT_CWD, PILOT_DISABLED_FEATURES, PILOT_MODEL_URL,
  type CodexReadOnlyTurn,
} from './read-only-turn-protocol';

export type { CodexReadOnlyTurn, CodexReadOnlyTurnEvent, CodexReadOnlyTurnResult } from './read-only-turn-protocol';

// Official @openai/codex-linux-x64, vendor/x86_64-unknown-linux-musl/bin/codex.
// 0.175.0 is the WS03-compatible pin; 0.176.0 is retained for offline protocol verification.
const CODEX_SHA256_BY_SIZE: Readonly<Record<number, string>> = {
  293550904: 'fa832e9d70ff4dd36ae29ac1fa3bfa58f37d4a54e5c0ebfa7b05829bdadf28b0',
  299205424: '55136c2cdc8689da641b14e1cc72809bc9b62db73559aff6dab6ce455bf3ac46',
};
const OFFLINE_CONFIG = `# Craft fixture pilot: do not reuse a sign-in home.
approval_policy = "never"
sandbox_mode = "read-only"
web_search = "disabled"
mcp_servers = {}
allow_login_shell = false
cli_auth_credentials_store = "file"
openai_base_url = "${PILOT_MODEL_URL}"
[analytics]
enabled = false
[agents]
enabled = true
max_concurrent_threads_per_session = 2
max_depth = 1
[features]
${PILOT_DISABLED_FEATURES.map(key => `${key} = false`).join('\n')}
`;

const NO_CONFIG_NAMES = /^(?:\.(?:git|codex|agents)|agents(?:\.override)?\.md|skills|hooks|plugins)$/i;
const MAX_FIXTURE_ENTRIES = 1_024;
const PROFILE_LOCK = '.craft-fixture-lock';

export interface CodexReadOnlyTurnOptions {
  enabled: boolean;
  /** Trusted path to the staged Linux x64 musl executable. No PATH lookup. */
  executable: string;
  /** Dedicated, private, synthetic fixture directory. The caller owns and audits its content. */
  fixtureDir: string;
  /** Dedicated directory from createCodexFixtureState(), never a native login profile. */
  stateDir: string;
}

/** Create a caller-owned, credential-free profile; retain it together with the thread ID. */
export async function createCodexFixtureState(scratchDir: string): Promise<string> {
  if (!isAbsolute(scratchDir)) throw new Error('Codex fixture scratch directory must be absolute');
  const stateDir = await mkdtemp(join(await realpath(scratchDir), 'codex-fixture-'));
  await writeFile(join(stateDir, 'config.toml'), OFFLINE_CONFIG, { mode: 0o600, flag: 'wx' });
  await writeFile(join(stateDir, PROFILE_LOCK), '', { mode: 0o600, flag: 'wx' });
  return stateDir;
}

/** Start a fresh, durable root in the strictly offline fixture process. */
export function startCodexReadOnlyTurn(options: CodexReadOnlyTurnOptions): Promise<CodexReadOnlyTurn> {
  return open(options);
}

/** Resume the caller's exact root; there is no fallback to a new thread or other backend. */
export async function resumeCodexReadOnlyTurn(
  options: CodexReadOnlyTurnOptions, threadId: string,
): Promise<CodexReadOnlyTurn> {
  if (!isPilotThreadId(threadId)) throw new Error('Invalid Codex fixture thread ID');
  return open(options, threadId);
}

async function validateFixture(root: string): Promise<void> {
  let entries = 0;
  const directories = [root];
  for (const dir of directories) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (++entries > MAX_FIXTURE_ENTRIES || NO_CONFIG_NAMES.test(entry.name)) {
        throw new Error('Codex fixture must be small and contain no project configuration');
      }
      const path = join(dir, entry.name);
      if (entry.isDirectory()) directories.push(path);
      else if (!entry.isFile() || (await lstat(path)).nlink !== 1) {
        throw new Error('Codex fixture only supports ordinary files and directories without links');
      }
    }
  }
}

function contains(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}

function quote(arg: string): string {
  return `'${arg.replaceAll("'", "'\\''")}'`;
}

/** @internal Common namespace setup for the runner and the opt-in native sandbox probe. */
export function fixtureNamespaceArgs(executable: string, fixture: string, state: string): string[] {
  return [
    '/usr/bin/bwrap', '--unshare-all', '--unshare-net', '--new-session', '--die-with-parent',
    '--hostname', 'craft-codex-fixture', '--cap-drop', 'ALL', '--clearenv',
    '--ro-bind', '/usr/bin', '/usr/bin', '--ro-bind', '/usr/lib', '/usr/lib',
    '--ro-bind', '/usr/lib64', '/usr/lib64',
    '--symlink', 'usr/bin', '/bin', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
    '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--dir', '/tmp/home',
    '--setenv', 'HOME', '/tmp/home', '--setenv', 'CODEX_HOME', '/profile',
    '--setenv', 'PATH', '/usr/bin:/bin', '--setenv', 'SHELL', '/bin/sh',
    '--ro-bind', fixture, PILOT_CWD, '--bind', state, '/profile',
    '--ro-bind', join(state, 'config.toml'), '/profile/config.toml',
    '--ro-bind', join(state, PROFILE_LOCK), `/profile/${PROFILE_LOCK}`,
    '--ro-bind', executable, '/runtime/codex',
    '--remount-ro', '/', '--chdir', PILOT_CWD, '--', '/runtime/codex',
  ];
}

async function open(options: CodexReadOnlyTurnOptions, resumeId?: string): Promise<CodexReadOnlyTurn> {
  if (options.enabled !== true || process.platform !== 'linux' || process.arch !== 'x64') {
    throw new Error('Offline Codex fixture pilot is disabled or unavailable on this platform');
  }
  if (![options.executable, options.fixtureDir, options.stateDir].every(isAbsolute)) {
    throw new Error('Codex fixture paths must be absolute');
  }

  let launcherDir: string | undefined;
  let client: CodexAppServerClient | undefined;
  try {
    const [executable, fixture, state] = await Promise.all(
      [realpath(options.executable), realpath(options.fixtureDir), realpath(options.stateDir)],
    );
    const fixtureStat = await lstat(fixture);
    const stateStat = await lstat(state);
    if (!fixtureStat.isDirectory() || !stateStat.isDirectory() ||
        fixtureStat.uid !== process.getuid?.() || stateStat.uid !== process.getuid?.() ||
        (fixtureStat.mode & 0o077) !== 0 || (stateStat.mode & 0o077) !== 0 ||
        contains(state, fixture) || contains(fixture, state) || contains(fixture, executable) || contains(state, executable)) {
      throw new Error('Unsafe fixture or state directory');
    }
    await validateFixture(fixture);
    const config = join(state, 'config.toml');
    const lock = join(state, PROFILE_LOCK);
    const [configStat, lockStat] = await Promise.all([lstat(config), lstat(lock)]);
    if (!lockStat.isFile() || lockStat.nlink !== 1 || !configStat.isFile() || configStat.nlink !== 1 ||
        configStat.size !== Buffer.byteLength(OFFLINE_CONFIG) || await readFile(config, 'utf8') !== OFFLINE_CONFIG ||
        (await readdir(state)).includes('auth.json')) {
      throw new Error('Expected the dedicated credential-free fixture profile');
    }
    const executableStat = await lstat(executable);
    const expectedHash = CODEX_SHA256_BY_SIZE[executableStat.size];
    if (!executableStat.isFile() || !expectedHash) throw new Error('Unexpected runtime');
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(executable)) hash.update(chunk);
    if (hash.digest('hex') !== expectedHash) throw new Error('Unexpected runtime');

    // The shared transport only launches an explicit executable with stdio args.
    // This private one-use launcher adds mandatory outer isolation, never a fallback.
    launcherDir = await mkdtemp(join(dirname(state), '.codex-launch-'));
    const launcher = join(launcherDir, 'run');
    const args = [
      '/usr/bin/flock', '--exclusive', '--nonblock', '--no-fork', lock,
      ...fixtureNamespaceArgs(executable, fixture, state),
      'app-server', '--strict-config', '--listen', 'stdio://',
    ];
    await writeFile(launcher, `#!/bin/sh\nexec ${args.map(quote).join(' ')}\n`, { mode: 0o700, flag: 'wx' });
    client = await CodexAppServerClient.start({ executable: launcher, cwd: fixture, env: {} });
    return await openReadOnlyThread(client, resumeId);
  } catch {
    client?.close();
    throw new Error('Could not launch the pinned offline Codex fixture runner under the required policy');
  } finally {
    if (launcherDir) {
      // This is only our one-use script; the caller owns fixture and state retention.
      await unlink(join(launcherDir, 'run')).catch(() => {});
      await rmdir(launcherDir).catch(() => {});
    }
  }
}
