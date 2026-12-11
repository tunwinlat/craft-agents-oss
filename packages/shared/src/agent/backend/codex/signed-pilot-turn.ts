import { lstat, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { CodexAppServerClient } from './app-server-client';
import { createAttestedSignedTurn, isPilotThreadId, type CodexReadOnlyTurn } from './read-only-turn-protocol';
import { attestSignedPilotRoot, SIGNED_FIXTURE_CODEX, SIGNED_FIXTURE_PROFILE, SIGNED_PILOT_CONFIG } from './signed-fixture-policy';
import {
  MASKED_PROFILE_DIRS, pinSignedFixtureExecutable, probeSignedPilotSandbox, quoteSignedFixtureArg, signedFixtureNamespaceArgs,
} from './signed-fixture-preflight';

export type { CodexReadOnlyTurn, CodexReadOnlyTurnEvent, CodexReadOnlyTurnResult } from './read-only-turn-protocol';

const CONFIG_NAME = /^(?:\.(?:git|codex|agents|env)(?:\..*)?|agents(?:\.override)?\.md|skills?|hooks?|plugins?|rules)$/i;

function contains(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}

async function privateRoot(path: string): Promise<string> {
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
    throw new Error('Expected an owner-only directory');
  }
  return realpath(path);
}

/** Inspect metadata only. In particular, never open auth, cache, or rollout files. */
async function checkTree(root: string, kind: 'fixture' | 'profile'): Promise<void> {
  const fixture = kind === 'fixture';
  const dirs = [root];
  let count = 0;
  let bytes = 0;
  for (const dir of dirs) {
    for (const entry of await readdir(dir)) {
      const masked = !fixture && dir === root && MASKED_PROFILE_DIRS.some(name => name === entry);
      if (++count > (fixture ? 1_024 : 8_192) || (!masked && CONFIG_NAME.test(entry)) ||
          (entry.toLowerCase() === 'config.toml' && (fixture || dir !== root))) {
        throw new Error('Unexpected entry in dedicated Codex directory');
      }
      const path = join(dir, entry);
      const stat = await lstat(path);
      if (stat.uid !== process.getuid?.() || (stat.mode & (fixture ? 0o077 : 0o022)) !== 0 ||
          (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1))) {
        throw new Error('Unexpected link, owner, or file type in dedicated Codex directory');
      }
      // These exact directories are overmounted, not traversed. Reject links or files at the mount point.
      if (masked) {
        if (!stat.isDirectory()) throw new Error('Expected a directory at the profile mask');
        continue;
      }
      if (stat.isDirectory()) {
        if (!fixture && dir === root && /^(?:config\.toml|auth\.json)$/i.test(entry)) {
          throw new Error('Expected a regular profile file');
        }
        dirs.push(path);
      } else if (fixture && (bytes += stat.size) > 4 * 1024 * 1024) {
        throw new Error('Synthetic Codex fixture is too large');
      }
    }
  }
  if (fixture && bytes === 0) throw new Error('Synthetic Codex fixture is empty');
}

/**
 * Private staging only. The caller owns an isolated, signed-in Codex profile and a dedicated
 * synthetic fixture. Never pass UI-selected paths, a real workspace, or a shared login profile.
 * Serialize login/logout with turns. Persist this handle's exact root ID with the profile.
 */
export async function openSignedCodexPilotTurn(options: {
  executable: string;
  profileDir: string;
  fixtureDir: string;
  resumeThreadId?: string;
}): Promise<CodexReadOnlyTurn> {
  const { executable, profileDir, fixtureDir, resumeThreadId } = options;
  if (process.platform !== 'linux' || process.arch !== 'x64' ||
      ![executable, profileDir, fixtureDir].every(path => typeof path === 'string' && isAbsolute(path))) {
    throw new Error('Codex signed pilot requires absolute Linux x64 paths');
  }
  if (resumeThreadId !== undefined && !isPilotThreadId(resumeThreadId)) {
    throw new Error('Invalid Codex signed pilot thread ID');
  }

  let scratch: string | undefined;
  let client: CodexAppServerClient | undefined;
  let stage = 'unsafe fixture or profile directory';
  try {
    const [fixture, profile, home, runtimePath] = await Promise.all([
      privateRoot(fixtureDir), privateRoot(profileDir), realpath(homedir()), realpath(executable),
    ]);
    if (contains(profile, fixture) || contains(fixture, profile) ||
        [fixture, profile].some(root => contains(root, home) || contains(root, runtimePath))) {
      throw new Error('Overlapping paths');
    }
    await checkTree(fixture, 'fixture');
    stage = 'unsafe operator profile';
    await checkTree(profile, 'profile');
    stage = 'missing or unsafe ChatGPT login file';
    const auth = await lstat(join(profile, 'auth.json'));
    if (!auth.isFile() || auth.uid !== process.getuid?.() || auth.nlink !== 1 || (auth.mode & 0o077) !== 0) {
      throw new Error('Expected a private Codex login file');
    }

    stage = 'runtime pin';
    const runtime = await pinSignedFixtureExecutable(runtimePath);
    stage = 'generated policy';
    scratch = await mkdtemp('/tmp/craft-codex-beta-');
    const config = join(scratch, 'config.toml');
    await writeFile(config, SIGNED_PILOT_CONFIG, { flag: 'wx', mode: 0o400 });
    stage = 'read-only / no tool network isolation probe';
    await probeSignedPilotSandbox(runtime, scratch, config);

    stage = 'app-server initialization or profile busy';
    const launcher = join(scratch, 'run');
    const args = [
      '/usr/bin/flock', '--exclusive', '--nonblock', '--no-fork', profile, '/usr/bin/bwrap',
      ...signedFixtureNamespaceArgs(runtime, { fixture, config, resolver: '/etc/resolv.conf', profile, hostNetwork: true }),
      SIGNED_FIXTURE_CODEX, 'app-server', '--strict-config', '--listen', 'stdio://',
    ];
    await writeFile(launcher, `#!/bin/sh\numask 077\nexec ${args.map(quoteSignedFixtureArg).join(' ')}\n`, { flag: 'wx', mode: 0o700 });
    client = await CodexAppServerClient.start({ executable: launcher, cwd: scratch, env: {}, experimentalApi: true });
    stage = resumeThreadId === undefined ? 'root policy attestation' : 'resume root policy attestation';
    const threadId = await attestSignedPilotRoot(client, resumeThreadId);
    return createAttestedSignedTurn(client, threadId, SIGNED_FIXTURE_PROFILE);
  } catch {
    client?.close();
    // Avoid reflecting profile paths, credentials, stderr, or raw server error bodies.
    throw new Error(`Codex signed pilot could not open a turn: ${stage}`);
  } finally {
    if (scratch) await rm(scratch, { recursive: true, force: true }).catch(() => {});
  }
}
