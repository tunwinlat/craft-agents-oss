import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { CodexAppServerClient } from './app-server-client';
import { PILOT_CWD } from './read-only-turn-protocol';
import {
  attestSignedFixtureRoot, SIGNED_FIXTURE_CODEX, SIGNED_FIXTURE_CONFIG,
  SIGNED_FIXTURE_CONFIG_PATH, SIGNED_FIXTURE_PROFILE,
} from './signed-fixture-policy';

const CODEX_0175_SIZE = 293550904;
const CODEX_0175_SHA256 = 'fa832e9d70ff4dd36ae29ac1fa3bfa58f37d4a54e5c0ebfa7b05829bdadf28b0';
const AUTH_PATH = '/profile/auth.json';
const CA_PATH = '/etc/ssl/certs/ca-certificates.crt';
// Codex itself can leave these under CODEX_HOME during login or CLI startup. Never mount their contents.
export const MASKED_PROFILE_DIRS = ['skills', '.tmp', 'tmp'] as const;
// Exact host tools and loader dependencies on WS03. No /usr, /etc or home tree mounts.
const SYSTEM_FILES = [
  '/bin/bash', '/usr/bin/bwrap', '/lib64/ld-linux-x86-64.so.2',
  ...['libc.so.6', 'libcap.so.2', 'libpcre2-8.so.0', 'libselinux.so.1', 'libtinfo.so.6']
    .map(file => `/usr/lib/x86_64-linux-gnu/${file}`),
  CA_PATH,
];

function fakeAuth(): string {
  const claims = Buffer.from(JSON.stringify({
    email: 'craft-fixture@example.invalid',
    'https://api.openai.com/auth': { chatgpt_plan_type: 'plus', chatgpt_account_id: 'fake-account' },
  })).toString('base64url');
  return `${JSON.stringify({ auth_mode: 'chatgpt', last_refresh: new Date().toISOString(), tokens: {
    id_token: `e30.${claims}.invalid-signature`, access_token: 'craft-fake-access-marker',
    refresh_token: 'craft-fake-refresh-marker', account_id: 'fake-account',
  } })}\n`;
}

/** Shared exact WS03 mounts. The host network variant is only for the signed pilot. */
export function signedFixtureNamespaceArgs(executable: string, options: {
  fixture: string; config: string; resolver: string; profile?: string; auth?: string; hostNetwork: boolean;
}): string[] {
  return [
    '--unshare-all', options.hostNetwork ? '--share-net' : '--unshare-net',
    '--new-session', '--die-with-parent', '--cap-drop', 'ALL',
    '--hostname', 'craft-codex-fixture', '--clearenv', '--proc', '/proc', '--dev', '/dev',
    '--size', '16777216', '--tmpfs', '/tmp', '--dir', '/tmp/home',
    ...(options.profile ? [
      '--bind', options.profile, '/profile',
      ...MASKED_PROFILE_DIRS.flatMap(dir => ['--size', '16777216', '--tmpfs', `/profile/${dir}`]),
      '--remount-ro', '/profile/skills',
    ] : ['--size', '33554432', '--tmpfs', '/profile']),
    '--setenv', 'HOME', '/tmp/home', '--setenv', 'CODEX_HOME', '/profile', '--setenv', 'LC_ALL', 'C',
    '--setenv', 'PATH', '/bin:/usr/bin', '--setenv', 'SHELL', '/bin/bash', '--setenv', 'SSL_CERT_FILE', CA_PATH,
    ...SYSTEM_FILES.flatMap(file => ['--ro-bind', file, file]),
    '--ro-bind', options.resolver, '/etc/resolv.conf',
    '--ro-bind', options.fixture, PILOT_CWD,
    '--ro-bind', options.config, SIGNED_FIXTURE_CONFIG_PATH,
    ...(options.auth ? ['--ro-bind', options.auth, AUTH_PATH] : []),
    '--ro-bind', executable, SIGNED_FIXTURE_CODEX,
    '--remount-ro', '/', '--chdir', PILOT_CWD, '--',
  ];
}

export async function pinSignedFixtureExecutable(executable: string): Promise<string> {
  const runtime = await realpath(executable);
  const stat = await lstat(runtime);
  if (!stat.isFile() || stat.size !== CODEX_0175_SIZE) throw new Error('Wrong executable');
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(runtime)) hash.update(chunk);
  if (hash.digest('hex') !== CODEX_0175_SHA256) throw new Error('Wrong executable');
  return runtime;
}

export function quoteSignedFixtureArg(arg: string): string { return `'${arg.replaceAll("'", "'\\''")}'`; }

function probe(namespace: string[], command: string[]): void {
  const result = spawnSync('/usr/bin/bwrap', [...namespace, ...command], {
    env: {}, stdio: 'ignore', timeout: 10_000, killSignal: 'SIGKILL',
  });
  if (result.status !== 0 || result.error) throw new Error('Sandbox probe failed');
}

const MOUNT_CHECK = `
for path in / /fixture /fixture/sample.txt /runtime ${SIGNED_FIXTURE_CODEX} /etc /etc/resolv.conf ${SYSTEM_FILES.join(' ')}; do
  [[ -e $path && ! -w $path ]] || exit 1
done
`;
const OUTER_CHECK = `
${MOUNT_CHECK}
[[ -r ${SIGNED_FIXTURE_CONFIG_PATH} && ! -w ${SIGNED_FIXTURE_CONFIG_PATH} && ! -w ${AUTH_PATH} ]] || exit 1
IFS= read -r marker < ${AUTH_PATH} || exit 1
[[ $marker == *craft-fake-access-marker* && ! -e $1 ]] || exit 1
`;
const INNER_CHECK = `
${MOUNT_CHECK}
IFS= read -r sample < /fixture/sample.txt || exit 1
[[ $sample == 'Synthetic signed fixture' && ! -e $1 && $BASHPID != "$2" ]] || exit 1
if ( : < ${AUTH_PATH} ) 2>/dev/null; then exit 1; fi
for root in /proc/[0-9]*/root; do
  if ( : < "$root${AUTH_PATH}" ) 2>/dev/null; then exit 1; fi
done
if ( : > /profile/denied ) 2>/dev/null; then exit 1; fi
if ( : >> ${SIGNED_FIXTURE_CONFIG_PATH} ) 2>/dev/null; then exit 1; fi
if ( : >> /fixture/sample.txt ) 2>/dev/null; then exit 1; fi
if ( : > /fixture/denied ) 2>/dev/null; then exit 1; fi
for host in 127.0.0.1 ::1; do
  if error=$( ( : < /dev/tcp/$host/1 ) 2>&1 ); then exit 1; fi
  # Require socket denial, not just a failed connection in the offline outer namespace.
  [[ $error == *'socket: Operation not permitted'* ]] || exit 1
done
`;

function innerCommand(marker: string): string[] {
  return [SIGNED_FIXTURE_CODEX, 'sandbox', '--permission-profile', SIGNED_FIXTURE_PROFILE, '--cd', PILOT_CWD,
    '--', '/bin/bash', '-c', '/bin/bash -c "$1" probe "$2" "$BASHPID"; exit $?', 'probe', INNER_CHECK, marker];
}

/** Probe the signed launch shape using only a disposable marker profile, never the caller's profile. */
export async function probeSignedPilotSandbox(runtime: string, scratch: string, config: string): Promise<void> {
  const fixture = join(scratch, 'probe-fixture');
  const profile = join(scratch, 'probe-profile');
  const marker = join(scratch, 'unmounted-marker');
  await Promise.all([mkdir(fixture, { mode: 0o700 }), mkdir(profile, { mode: 0o700 })]);
  await Promise.all([
    writeFile(join(fixture, 'sample.txt'), 'Synthetic signed fixture\n', { flag: 'wx', mode: 0o600 }),
    writeFile(join(profile, 'auth.json'), 'craft-fake-access-marker\n', { flag: 'wx', mode: 0o600 }),
    writeFile(marker, '', { flag: 'wx', mode: 0o600 }),
    ...MASKED_PROFILE_DIRS.map(async dir => {
      await mkdir(join(profile, dir), { mode: 0o700 });
      await writeFile(join(profile, dir, 'must-be-masked'), '', { flag: 'wx', mode: 0o600 });
    }),
  ]);
  const args = signedFixtureNamespaceArgs(runtime, { fixture, config, resolver: '/etc/resolv.conf', profile, hostNetwork: true });
  const outer = `${MOUNT_CHECK}
[[ -w /profile && -w ${AUTH_PATH} && -r ${SIGNED_FIXTURE_CONFIG_PATH} && ! -w ${SIGNED_FIXTURE_CONFIG_PATH} && ! -e $1 ]] || exit 1
for path in ${MASKED_PROFILE_DIRS.map(dir => `/profile/${dir}`).join(' ')}; do
  [[ -d $path && ! -e $path/must-be-masked ]] || exit 1
done
[[ ! -w /profile/skills ]] || exit 1
IFS= read -r marker < ${AUTH_PATH} && [[ $marker == craft-fake-access-marker ]]
`;
  for (const command of [['/bin/bash', '-c', outer, 'probe', marker], innerCommand(marker)]) {
    await new Promise<void>((resolve, reject) => {
      const child = spawn('/usr/bin/bwrap', [...args, ...command], { env: {}, stdio: 'ignore' });
      const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
      const finish = (success: boolean) => {
        clearTimeout(timer);
        if (success) resolve(); else reject(new Error('Sandbox probe failed'));
      };
      child.once('error', () => finish(false));
      child.once('exit', code => finish(code === 0));
    });
  }
}

/**
 * WS03-only, offline readiness check for a future signed fixture. Accepts no caller profile,
 * fixture, prompt, or endpoint; generates only fake markers and never opens a turn.
 */
export async function verifyCodexSignedFixtureIsolation(executable: string): Promise<void> {
  if (process.platform !== 'linux' || process.arch !== 'x64' || !isAbsolute(executable)) {
    throw new Error('Codex signed fixture preflight requires an absolute Linux x64 executable path');
  }
  let scratch: string | undefined;
  let client: CodexAppServerClient | undefined;
  let stage = 'runtime pin';
  try {
    const runtime = await pinSignedFixtureExecutable(executable);

    stage = 'synthetic setup';
    scratch = await mkdtemp('/tmp/craft-codex-signed-');
    const fixture = join(scratch, 'fixture');
    const marker = join(scratch, 'unmounted-marker');
    await mkdir(fixture, { mode: 0o700 });
    for (const [path, contents] of [
      [marker, 'Not visible in either namespace\n'],
      [join(fixture, 'sample.txt'), 'Synthetic signed fixture\n'],
      [join(scratch, 'auth.json'), fakeAuth()],
      [join(scratch, 'config.toml'), SIGNED_FIXTURE_CONFIG],
      [join(scratch, 'resolv.conf'), 'nameserver 127.0.0.1\n'],
    ] as const) {
      await writeFile(path, contents, { flag: 'wx', mode: 0o600 });
    }
    const namespace = signedFixtureNamespaceArgs(runtime, {
      fixture, config: join(scratch, 'config.toml'), resolver: join(scratch, 'resolv.conf'),
      auth: join(scratch, 'auth.json'), hostNetwork: false,
    });
    stage = 'outer mount boundary';
    probe(namespace, ['/bin/bash', '-c', OUTER_CHECK, 'probe', marker]);
    stage = 'inner command and descendant isolation';
    probe(namespace, innerCommand(marker));

    stage = 'app-server init';
    const launcher = join(scratch, 'run');
    const args = ['/usr/bin/bwrap', ...namespace, SIGNED_FIXTURE_CODEX, 'app-server', '--strict-config', '--listen', 'stdio://'];
    await writeFile(launcher, `#!/bin/sh\nexec ${args.map(quoteSignedFixtureArg).join(' ')}\n`, { flag: 'wx', mode: 0o700 });
    client = await CodexAppServerClient.start({ executable: launcher, cwd: fixture, env: {}, experimentalApi: true });
    stage = 'root policy attestation';
    await attestSignedFixtureRoot(client);
  } catch {
    // Never surface stderr, arbitrary RPC failure bodies or the synthetic profile contents.
    throw new Error(`Codex signed fixture preflight failed: ${stage}`);
  } finally {
    client?.close();
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }
}
