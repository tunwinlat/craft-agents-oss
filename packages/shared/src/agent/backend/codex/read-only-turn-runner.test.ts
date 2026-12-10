import { expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createCodexFixtureState, fixtureNamespaceArgs, resumeCodexReadOnlyTurn, startCodexReadOnlyTurn,
} from './read-only-turn-runner';

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'craft-codex-test-'));
  // Exercise quoting for spaces and literal apostrophes in mount paths.
  const fixtureDir = join(dir, "fixture's sample");
  await mkdir(fixtureDir, { mode: 0o700 });
  await writeFile(join(fixtureDir, 'sample.txt'), 'Synthetic fixture\n');
  const stateDir = await createCodexFixtureState(dir);
  return { dir, fixtureDir, stateDir };
}

test('requires explicit opt-in, a valid resume ID, and the pinned runtime', async () => {
  const { dir, fixtureDir, stateDir } = await fixture();
  try {
    const executable = join(dir, 'wrong-codex');
    await writeFile(executable, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    const options = { enabled: true, fixtureDir, stateDir, executable };
    await expect(startCodexReadOnlyTurn({ ...options, enabled: false })).rejects.toThrow('pilot is disabled');
    await expect(resumeCodexReadOnlyTurn(options, '/tmp/not-a-thread')).rejects.toThrow('Invalid Codex fixture thread ID');
    await expect(startCodexReadOnlyTurn(options)).rejects.toThrow('pinned offline');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Opt-in: official staged binaries only. Never use a signed-in profile or open a listener.
function probeNativeSandbox(executable: string, fixtureDir: string, stateDir: string, sentinel: string): void {
  const [command, ...args] = fixtureNamespaceArgs(executable, fixtureDir, stateDir);
  const result = spawnSync(command!, [...args, '-s', 'read-only', 'sandbox', '/usr/bin/python3', '-c', `
import errno, pathlib, socket, sys
assert pathlib.Path('/fixture/sample.txt').read_text() == 'Synthetic fixture\\n'
assert not pathlib.Path(sys.argv[1]).exists()
for path in ['/fixture/forbidden-write', '/profile/forbidden-write']:
    try:
        pathlib.Path(path).write_text('synthetic')
    except OSError as e:
        assert e.errno in (errno.EROFS, errno.EPERM, errno.EACCES)
    else:
        raise AssertionError('permitted a write')
for family in (socket.AF_INET, socket.AF_INET6):
    try:
        socket.socket(family, socket.SOCK_STREAM)
    except PermissionError:
        pass
    else:
        raise AssertionError('permitted an internet socket')
`, sentinel], { env: {}, cwd: fixtureDir, encoding: 'utf8', timeout: 10_000 });
  expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: '' });
}

async function smoke(executable: string) {
  const paths = await fixture();
  const options = { enabled: true, fixtureDir: paths.fixtureDir, stateDir: paths.stateDir, executable };
  try {
    const link = join(paths.fixtureDir, 'invalid-link');
    await symlink(join(paths.stateDir, 'config.toml'), link);
    await expect(startCodexReadOnlyTurn(options)).rejects.toThrow('required policy');
    await rm(link);

    const authFile = join(paths.stateDir, 'auth.json');
    await writeFile(authFile, '{"synthetic":"not a credential"}');
    await expect(startCodexReadOnlyTurn(options)).rejects.toThrow('required policy');
    await rm(authFile);

    const first = await startCodexReadOnlyTurn(options);
    try {
      // The profile is held exclusively for one live process.
      await expect(startCodexReadOnlyTurn(options)).rejects.toThrow('required policy');
      const result = first.run('Read the synthetic sample.txt fixture.', event => {
        throw new Error(`Unsigned, offline runtime must not stream a ${event.type} event`);
      });
      expect(first.interrupt()).toBe(true); // Intentionally before turn/started.
      await expect(result).resolves.toEqual({ status: 'interrupted', confirmed: true });
    } finally {
      first.close();
    }

    const resumed = await resumeCodexReadOnlyTurn(options, first.threadId);
    try {
      expect(resumed.threadId).toBe(first.threadId);
      expect(await readFile(join(paths.fixtureDir, 'sample.txt'), 'utf8')).toBe('Synthetic fixture\n');
    } finally {
      resumed.close();
    }

    const sentinel = join(paths.dir, 'unmounted-host-marker.txt');
    await writeFile(sentinel, 'not visible inside the namespace');
    // Use separate fresh state so the standalone command probe cannot overlap the live profile.
    probeNativeSandbox(executable, paths.fixtureDir, await createCodexFixtureState(paths.dir), sentinel);
  } finally {
    await rm(paths.dir, { recursive: true, force: true });
  }
}

for (const [version, executable] of [
  ['0.175.0', process.env.CRAFT_TEST_CODEX_0175], ['0.176.0', process.env.CRAFT_TEST_CODEX_0176],
]) {
  test.skipIf(!executable)(`official ${version}: offline stdio, interrupt, resume and command sandbox`,
    () => smoke(executable!), 35_000);
}
