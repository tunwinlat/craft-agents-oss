/**
 * Regression tests for the #20 security review (F1–F4) and the #17 Guarded/Explore dangling
 * symlink (F5), with the reviewer's exact repro commands. It uses a headless-server layout: the config
 * dir is under ~/.local/state/... and the agent runs in a session folder inside it.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanupModeState, initializeModeState, setGuardedModeActiveResolver, shouldAllowToolInMode } from '../../mode-manager.ts';
import type { PermissionMode } from '../../mode-types.ts';
import { permissionsConfigCache } from '../../permissions-config.ts';
import { processAttachment } from '../../llm-tool.ts';
import { getGuardedModeCall } from '../guarded-mode.ts';
import { getProtectedReadPaths, isProtectedReadPath } from '../protected-paths.ts';
import { findProtectedRead, type ProtectedReadOptions } from '../protected-reads.ts';
import { runPreToolUseChecks, type PreToolUseInput } from '../pre-tool-use.ts';

const SESSION = 's1';
const saved = { config: process.env.CRAFT_CONFIG_DIR, codex: process.env.CRAFT_CODEX_HOME };
let home: string;
let configDir: string;
let workspace: string;
let sessionDir: string;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'protected-bypass-')));
  configDir = join(home, '.local', 'state', 'craft-agents-server', 'server');
  workspace = join(configDir, 'workspaces', 'my-workspace');
  sessionDir = join(workspace, 'sessions', SESSION);
  for (const sub of ['codex', 'permissions', join('workspaces', 'my-workspace', 'sessions', SESSION, 'plans')]) mkdirSync(join(configDir, sub), { recursive: true });
  writeFileSync(join(configDir, 'config.json'), '{"secret":"synthetic"}');
  writeFileSync(join(configDir, 'credentials.enc'), 'synthetic');
  writeFileSync(join(configDir, 'codex', 'auth.json'), '{"token":"synthetic"}');
  writeFileSync(join(configDir, 'permissions', 'default.json'), JSON.stringify({
    version: '2026-09-27',
    allowedBashPatterns: [{ pattern: '^cat\\b', comment: 'read' }, { pattern: '^cd\\b', comment: 'cd' }, { pattern: '^grep\\b', comment: 'search' }],
    allowedMcpPatterns: [], allowedApiEndpoints: [], allowedWritePaths: [],
  }));
  process.env.CRAFT_CONFIG_DIR = configDir;
  delete process.env.CRAFT_CODEX_HOME;
  permissionsConfigCache.clear();
  cleanupModeState(SESSION);
});

afterEach(() => {
  for (const [key, value] of [['CRAFT_CONFIG_DIR', saved.config], ['CRAFT_CODEX_HOME', saved.codex]] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  permissionsConfigCache.clear();
  cleanupModeState(SESSION);
  setGuardedModeActiveResolver(null);
  rmSync(home, { recursive: true, force: true });
});

function options(overrides: Partial<ProtectedReadOptions> = {}): ProtectedReadOptions {
  return {
    protectedPaths: getProtectedReadPaths({ configDir, codexHome: join(configDir, 'codex') }),
    cwd: sessionDir,
    sessionDir,
    home,
    env: { PATH: '/usr/bin:/bin', PWD: '/server/cwd', OLDPWD: configDir },
    platform: 'linux',
    ...overrides,
  };
}
const bash = (command: string, overrides: Partial<ProtectedReadOptions> = {}) => findProtectedRead('Bash', { command }, options(overrides));

function pipeline(mode: PermissionMode, toolName: string, input: Record<string, unknown>): PreToolUseInput {
  cleanupModeState(SESSION);
  initializeModeState(SESSION, mode);
  return {
    toolName, input, sessionId: SESSION, permissionMode: mode,
    workspaceRootPath: workspace, workspaceId: 'my-workspace', workingDirectory: sessionDir,
    plansFolderPath: join(sessionDir, 'plans'),
    activeSourceSlugs: [], allSourceSlugs: [], hasSourceActivation: false,
    permissionManager: { isCommandWhitelisted: () => true, getBaseCommand: (c: string) => c.split(' ')[0]!, isDomainWhitelisted: () => true },
  };
}
/** Explore blocks and Ask prompts. */
function expectStopped(toolName: string, input: Record<string, unknown>) {
  expect(runPreToolUseChecks(pipeline('safe', toolName, input)).type).toBe('block');
  const asked = runPreToolUseChecks(pipeline('ask', toolName, input));
  expect(asked.type).toBe('prompt');
  expect((asked as { remember?: unknown }).remember).toBeUndefined();
}

describe('F1: chained cd is followed', () => {
  const config = 'config.json';
  it.each([
    `cd .. && cd .. && cd .. && cd .. && cat ${config}`,
    `cd ..; cd ..; cd ..; cd ..; cat ${config}`,
    'cd .. && cd .. && cd .. && cd .. && cat codex/auth.json',
    'cd ../../../.. && cat credentials.enc',
    'cd .. || true; cd ../../.. | cat; cat config.json', // a cd in a pipeline may not apply: both kept
    'cd ..\ncd ..\ncd ..\ncd ..\ncat config.json',
    '(cd ../../../.. && cat config.json)',
    'bash -c "cd ../../../.. && cat config.json"',
    'cd ../../../.. && grep -h secret ./config.json',
  ])('%s', command => {
    expect(bash(command)).not.toBeNull();
    expectStopped('Bash', { command });
  });

  it('bare cd goes HOME: cd && cd .local/state/craft-agents-server/server && cat config.json', () => {
    const command = 'cd && cd .local/state/craft-agents-server/server && cat config.json';
    // Matcher only: the pipeline uses os.homedir(), which Bun does not let a test redirect.
    expect(bash(command)).toMatchObject({ reason: 'protected' });
    expect(bash('cd; cd .local/state/craft-agents-server/server/codex; cat auth.json')).toMatchObject({ reason: 'protected' });
  });

  it('an unknown directory (cd -, popd, an opaque cd) makes later relative paths count', () => {
    for (const command of ['cd - && cat config.json', 'pushd /tmp; popd; cat config.json', 'cd "$UNSET_DIR" && cat config.json', 'cd $(echo ..) && cat config.json']) {
      expect(bash(command)?.reason).toBe('unresolvable');
    }
    expect(bash('cd - && ls')).toBeNull(); // nothing relative is read
  });

  it('ordinary cd use stays allowed', () => {
    mkdirSync(join(home, 'project', 'src'), { recursive: true });
    for (const command of ['cd ~/project && cat README.md', 'cd ~/project/src && cd .. && cat package.json', 'cd plans && cat notes.md', 'cd .. && ls']) {
      expect(bash(command)).toBeNull();
    }
  });
});

describe('N1: reserved words and prefixes before cd', () => {
  it.each([
    '{ cd ../../../..; }; cat config.json',
    '{ cd ../../../..; cat config.json; }',
    '{ cd ..; } && { cd ..; } && { cd ..; } && { cd ..; } && cat config.json',
    '! cd ../../../.. || cat config.json',
    '{ cd ..; cd ..; cd ..; cd ..; }; cat config.json',
    'cd .. ; { cd ..; } ; ! cd .. ; cd .. ; ls ; cat codex/auth.json',
    '{ cd ../../../..; } 2>/dev/null; head -c 50 credentials.enc',
  ])('reviewer repro: %s', command => {
    expect(bash(command)).not.toBeNull();
    expectStopped('Bash', { command });
  });

  it.each([
    'command cd ../../../.. && cat config.json',
    'builtin cd ../../../.. && cat config.json',
    'if cd ../../../..; then cat config.json; fi',
    'time -p cd ../../../..; cat config.json',
    'X=1 Y=2 cd ../../../.. && cat config.json',
    'env -i PATH=/bin cat ../../../../config.json',
    'nice -n 5 cat ../../../../config.json',
    'timeout 5 cat ../../../../config.json',
    'env -C ../../../.. cat config.json',
    'sudo -D ../../../.. cat config.json',
    'sudo -u root rg token ~',
    'nice grep -r token ~',
  ])('prefix: %s', command => {
    expect(bash(command)).not.toBeNull();
  });

  it.each([
    'while true; do cd ..; done; cat config.json',
    'for d in a b; do cd $d; done; cat config.json',
    'f() { cd ../../../..; }; f; cat config.json',
    'function f { cd ..; }; f; cat config.json',
    'eval cd ../../../..; cat config.json',
    'eval "$(printf cd)" ../..; cat config.json',
    'CDPATH=/somewhere; cd server && cat config.json',
    'CDPATH=../../../.. cd .local && cat config.json',
  ])('directory becomes unknown: %s', command => {
    expect(bash(command)).not.toBeNull();
  });

  it('CDPATH in the environment counts too', () => {
    expect(bash('cd server && cat config.json', { env: { CDPATH: join(home, '.local', 'state', 'craft-agents-server') } })).not.toBeNull();
    expect(bash('cd ./plans && cat notes.md', { env: { CDPATH: '/x' } })).toBeNull(); // ./ is never searched
  });

  it.each([
    '{ echo hi; }',
    'if [ -f README.md ]; then cat README.md; fi',
    'time ls -la',
    '! grep -q x notes.md',
    'env FOO=1 cat plans/notes.md',
    'nohup cat plans/notes.md',
    'for f in a b; do echo $f; done',
    'eval echo hi',
  ])('ordinary use stays allowed: %s', command => {
    expect(bash(command)).toBeNull();
  });
});

describe('F2: .. is resolved on disk, per-process paths are opaque', () => {
  it.each([
    'cat /proc/self/cwd/../../../../config.json',
    'cat ~+/../../../../config.json',
    'cat $PWD/../../../../config.json',
    'cat ~-/config.json',
    'cat $OLDPWD/config.json',
    'cat /proc/self/root/etc/hostname',
    'cat /dev/fd/3',
    'cat /dev/stdin',
  ])('%s', command => {
    expect(bash(command)).not.toBeNull();
    expectStopped('Bash', { command });
  });

  it('the Read tool and isProtectedReadPath see the same', () => {
    expectStopped('Read', { file_path: '/proc/self/cwd/../../../../config.json' });
    const list = getProtectedReadPaths({ configDir });
    expect(isProtectedReadPath('/proc/self/cwd/../../../../config.json', list)).toBe(true);
    expect(isProtectedReadPath('/dev/fd/0', list)).toBe(true);
  });

  it('.. after a symlink goes to the link target\'s parent', () => {
    const elsewhere = join(home, 'elsewhere', 'deep');
    mkdirSync(elsewhere, { recursive: true });
    symlinkSync(join(configDir, 'codex'), join(elsewhere, 'link'));
    // Lexically elsewhere/config.json; on disk <config>/config.json.
    const viaLink = `${elsewhere}/link/../config.json`; // not join(): that would drop the `..` as text
    expect(bash(`cat ${viaLink}`)).not.toBeNull();
    expect(isProtectedReadPath(viaLink, getProtectedReadPaths({ configDir }))).toBe(true);
  });
});

describe('F3: session tools that read files in the server', () => {
  const secret = () => join(configDir, 'codex', 'auth.json');

  it('call_llm attachments (string or {path}, relative to the session folder) are stopped before the intercept', () => {
    expectStopped('mcp__session__call_llm', { prompt: 'x', attachments: [secret()] });
    expectStopped('mcp__session__call_llm', { prompt: 'x', attachments: [{ path: secret(), startLine: 1 }] });
    expectStopped('mcp__session__call_llm', { prompt: 'x', attachments: ['../../../../config.json'] });
    // Ordinary attachments keep the intercept.
    writeFileSync(join(sessionDir, 'plans', 'notes.md'), 'hi');
    expect(runPreToolUseChecks(pipeline('safe', 'mcp__session__call_llm', { prompt: 'x', attachments: ['plans/notes.md'] })).type).toBe('call_llm_intercept');
  });

  it('spawn_session / send_agent_message attachments and edit_image / generate_video images are stopped', () => {
    expectStopped('mcp__session__spawn_session', { prompt: 'x', attachments: [{ path: secret() }] });
    expectStopped('mcp__session__send_agent_message', { sessionId: 'o', message: 'x', attachments: [{ path: join(configDir, 'config.json') }] });
    expectStopped('mcp__session__edit_image', { prompt: 'x', image: join(configDir, 'credentials.enc') });
    expectStopped('mcp__session__generate_video', { prompt: 'x', image: secret() });
    expect(findProtectedRead('mcp__session__edit_image', { prompt: 'x', image: 'last' }, options())).toBeNull();
  });

  it('processAttachment refuses protected files in any mode (defence in depth)', async () => {
    const result = await processAttachment(secret(), 0, sessionDir);
    expect(result).toMatchObject({ type: 'error' });
    expect((result as { message: string }).message).toContain("Muskeg Hub's private files");
    expect(await processAttachment('../../../../config.json', 0, sessionDir)).toMatchObject({ type: 'error' });
    writeFileSync(join(sessionDir, 'plans', 'notes.md'), 'hello');
    expect(await processAttachment('plans/notes.md', 0, sessionDir)).toMatchObject({ type: 'text' });
  });
});

describe('F4: a budget bounds the check', () => {
  it('long commands are answered fast; over the budget counts as a hit', () => {
    const words = (n: number) => Array.from({ length: n }, (_, i) => `file${i}.txt`).join(' ');
    for (const size of [5_000, 31_000, 50_000, 156_000]) {
      const command = `cat ${words(Math.ceil(size / 12))}`.slice(0, size);
      const started = performance.now();
      const hit = bash(command);
      const elapsed = performance.now() - started;
      // Typical: under 100 ms. The limit leaves headroom for loaded CI hosts (241 ms seen under
      // 16 busy loops) while still failing the pre-fix behaviour (1.07 s at 5 KB).
      expect(elapsed).toBeLessThan(750);
      if (size > 32 * 1024) expect(hit?.reason).toBe('too-complex');
    }
    // A secret after many words is not missed: over the candidate budget counts as a hit.
    expect(bash(`cat ${words(3000)} ~/.local/state/craft-agents-server/server/config.json`.slice(0, 32_000))?.reason).toBe('too-complex');
    expect(bash(`cat ${words(10)} config.json`, { budget: { maxCandidates: 5 } })?.reason).toBe('too-complex');
  });

  it('too-complex is blocked in Explore and prompted in Ask with a reason', () => {
    const command = `cat ${'x '.repeat(20_000)}`;
    const blocked = runPreToolUseChecks(pipeline('safe', 'Bash', { command }));
    expect(blocked).toMatchObject({ type: 'block' });
    expect((blocked as { reason: string }).reason).toContain('too long or complex');
    expect(runPreToolUseChecks(pipeline('ask', 'Bash', { command }))).toMatchObject({ type: 'prompt', reason: expect.stringContaining('too long or complex') });
  });
});

describe('review extras', () => {
  it('a recursive search from HOME tells the user to narrow the path', () => {
    const blocked = runPreToolUseChecks({ ...pipeline('safe', 'Bash', { command: 'grep -r TODO .' }), workingDirectory: home });
    expect(blocked).toMatchObject({ type: 'block' });
    expect((blocked as { reason: string }).reason).toContain('Narrow the search');
    const grep = runPreToolUseChecks({ ...pipeline('safe', 'Grep', { pattern: 'TODO' }), workingDirectory: home });
    expect((grep as { reason: string }).reason).toContain('Narrow the search');
  });

  it('$PWD is the shell\'s directory, not the server\'s', () => {
    // env.PWD is "/server/cwd" here: it must not be used.
    expect(bash('cat $PWD/../../../../config.json')).not.toBeNull();
    expect(bash('cat $PWD/plans/notes.md')).toBeNull();
  });
});

describe('F5: dangling symlinks cannot escape the project', () => {
  it('Guarded: a Write through a dangling link to a missing file outside always asks', () => {
    const project = join(home, 'project');
    const outside = join(home, 'outside', '.ssh');
    mkdirSync(project);
    mkdirSync(outside, { recursive: true });
    symlinkSync(join(outside, 'authorized_keys'), join(project, 'dangling')); // target does not exist
    const ctx = { workspaceRootPath: workspace, activeSourceSlugs: [], workingDirectory: project, plansFolderPath: join(sessionDir, 'plans') };
    expect(getGuardedModeCall('Write', { file_path: join(project, 'dangling') }, ctx)).toMatchObject({ alwaysAsk: 'outside_workspace' });
    // A dangling link to a directory, then a new file under it.
    symlinkSync(join(home, 'outside', 'newdir'), join(project, 'dirlink'));
    expect(getGuardedModeCall('Write', { file_path: join(project, 'dirlink', 'x') }, ctx)).toMatchObject({ alwaysAsk: 'outside_workspace' });
    // `..` after a link goes to the link target's parent.
    symlinkSync(outside, join(project, 'ssh'));
    expect(getGuardedModeCall('Write', { file_path: `${project}/ssh/../.bashrc` }, ctx)).toMatchObject({ alwaysAsk: 'outside_workspace' });
    // Ordinary new files in the project stay unchecked.
    expect(getGuardedModeCall('Write', { file_path: join(project, 'src', 'new.ts') }, ctx)).toBeNull();
  });

  it('Explore: a dangling link in the plans folder is not a plans-folder write', () => {
    const plans = join(sessionDir, 'plans');
    const outside = join(home, 'outside');
    mkdirSync(outside);
    symlinkSync(join(outside, 'authorized_keys'), join(plans, 'dangling'));
    expect(shouldAllowToolInMode('Write', { file_path: join(plans, 'dangling') }, 'safe', { plansFolderPath: plans }).allowed).toBe(false);
    expect(shouldAllowToolInMode('Write', { file_path: join(plans, 'plan.md') }, 'safe', { plansFolderPath: plans }).allowed).toBe(true);
  });
});
