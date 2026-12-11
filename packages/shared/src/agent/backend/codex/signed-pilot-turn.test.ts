import { expect, test } from 'bun:test';
import { chmod, link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CodexAppServerClient } from './app-server-client';
import { openSignedCodexPilotTurn } from './index';
import { isPilotThreadId } from './read-only-turn-protocol';
import { attestSignedPilotRoot, SIGNED_FIXTURE_CODEX, SIGNED_PILOT_CONFIG } from './signed-fixture-policy';
import { pinSignedFixtureExecutable, probeSignedPilotSandbox, quoteSignedFixtureArg, signedFixtureNamespaceArgs } from './signed-fixture-preflight';

async function syntheticDirectories() {
  const scratch = await mkdtemp('/tmp/craft-signed-test-');
  const profileDir = join(scratch, 'profile');
  const fixtureDir = join(scratch, 'fixture');
  const executable = join(scratch, 'not-codex');
  await mkdir(profileDir, { mode: 0o700 });
  await mkdir(fixtureDir, { mode: 0o700 });
  await writeFile(executable, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  await writeFile(join(fixtureDir, 'release-notes.txt'), 'Synthetic fixture\n', { mode: 0o400 });
  return { scratch, profileDir, fixtureDir, executable };
}

test('fails closed for relative executable, invalid resume, overlap, missing login and unpinned runtime', async () => {
  const options = await syntheticDirectories();
  try {
    await expect(openSignedCodexPilotTurn({ ...options, executable: 'codex' })).rejects.toThrow('absolute Linux x64');
    await expect(openSignedCodexPilotTurn({ ...options, resumeThreadId: '../rollout' })).rejects.toThrow('Invalid Codex');
    await expect(openSignedCodexPilotTurn({ ...options, profileDir: options.fixtureDir })).rejects.toThrow('unsafe fixture');
    await expect(openSignedCodexPilotTurn(options)).rejects.toThrow('missing or unsafe ChatGPT login file');
    // A marker is sufficient to reach (but not pass) the runtime pin; no auth bytes are parsed.
    await writeFile(join(options.profileDir, 'auth.json'), 'invalid synthetic marker', { mode: 0o600 });
    await expect(openSignedCodexPilotTurn(options)).rejects.toThrow('runtime pin');
  } finally {
    await rm(options.scratch, { recursive: true, force: true });
  }
});

test.each(['symlink', 'hardlink', 'instruction', 'dotenv', 'shared'])('rejects fixture %s before touching the auth path', async kind => {
  const options = await syntheticDirectories();
  const path = join(options.fixtureDir, 'release-notes.txt');
  try {
    if (kind === 'symlink') await symlink(path, join(options.fixtureDir, 'link'));
    if (kind === 'hardlink') await link(path, join(options.fixtureDir, 'link'));
    if (kind === 'instruction') await writeFile(join(options.fixtureDir, 'AGENTS.md'), '', { mode: 0o600 });
    if (kind === 'dotenv') await writeFile(join(options.fixtureDir, '.env'), '', { mode: 0o600 });
    if (kind === 'shared') await chmod(path, 0o644);
    await expect(openSignedCodexPilotTurn(options)).rejects.toThrow('unsafe fixture or profile directory');
  } finally {
    await rm(options.scratch, { recursive: true, force: true });
  }
});

test('allows only real directory mount points for known auth-only Codex metadata', async () => {
  const options = await syntheticDirectories();
  try {
    const skills = join(options.profileDir, 'skills');
    const pluginCache = join(options.profileDir, '.tmp', 'plugins');
    await mkdir(join(skills, '.system'), { recursive: true, mode: 0o700 });
    await mkdir(pluginCache, { recursive: true, mode: 0o700 });
    await symlink(options.fixtureDir, join(pluginCache, 'link-to-mask'));
    await expect(openSignedCodexPilotTurn(options)).rejects.toThrow('missing or unsafe ChatGPT login file');
    await symlink(options.fixtureDir, join(options.profileDir, 'tmp'));
    await expect(openSignedCodexPilotTurn(options)).rejects.toThrow('unsafe operator profile');
  } finally {
    await rm(options.scratch, { recursive: true, force: true });
  }
});

const realExecutable = process.env.CRAFT_TEST_CODEX_0175;
test.skipIf(!realExecutable)('official 0.175.0: shared-net sandbox denials and disconnected credential-free named root', async () => {
  const options = await syntheticDirectories();
  let client: CodexAppServerClient | undefined;
  try {
    const runtime = await pinSignedFixtureExecutable(realExecutable!);
    const config = join(options.scratch, 'generated.toml');
    await writeFile(config, SIGNED_PILOT_CONFIG, { mode: 0o400 });
    await probeSignedPilotSandbox(runtime, options.scratch, config);

    // The test app-server never gets network access or an auth file, and never starts a turn.
    const callerConfig = join(options.profileDir, 'config.toml');
    await writeFile(callerConfig, 'invalid and must be masked', { mode: 0o600 });
    const launcher = join(options.scratch, 'run');
    const args = ['/usr/bin/flock', '--exclusive', '--nonblock', '--no-fork', options.profileDir, '/usr/bin/bwrap',
      ...signedFixtureNamespaceArgs(runtime, {
        fixture: options.fixtureDir, config, profile: options.profileDir, resolver: '/etc/resolv.conf', hostNetwork: false,
      }), SIGNED_FIXTURE_CODEX, 'app-server', '--strict-config', '--listen', 'stdio://'];
    await writeFile(launcher, `#!/bin/sh\numask 077\nexec ${args.map(quoteSignedFixtureArg).join(' ')}\n`, { mode: 0o700 });
    const launch = () => CodexAppServerClient.start({ executable: launcher, cwd: options.scratch, env: {}, experimentalApi: true });
    client = await launch();
    expect(isPilotThreadId(await attestSignedPilotRoot(client))).toBe(true);
    expect(await readFile(callerConfig, 'utf8')).toBe('invalid and must be masked');
    await expect(launch()).rejects.toThrow(); // Exclusive profile lock, even across processes.
  } finally {
    client?.close();
    await rm(options.scratch, { recursive: true, force: true });
  }
}, 35_000);
