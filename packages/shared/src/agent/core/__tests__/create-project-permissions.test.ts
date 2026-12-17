import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanupModeState, initializeModeState, setGuardedModeActiveResolver, shouldAllowToolInMode } from '../../mode-manager.ts';
import { permissionsConfigCache, type PermissionsContext } from '../../permissions-config.ts';
import { applyGuardedModeCheck, getGuardedModeCall, type GuardedModeCall, type GuardedModeCheck } from '../guarded-mode.ts';
import { shouldPromptInAskMode, type PermissionManagerLike, type PreToolUseInput } from '../pre-tool-use.ts';

// create_project permissions: Explore blocks it, Ask shows what will stand in the project (no
// "always allow"), Guarded never lets the judge decide whether a folder outside the caller's own
// working directory gets bound, and the judge sees a summary, not the raw arguments.

const TOOL = 'mcp__session__create_project';
const SESSION = 'create-project-permissions';
const originalConfigDir = process.env.CRAFT_CONFIG_DIR;
let configDir: string;
let workspaceRootPath: string;

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), 'cp-config-'));
  workspaceRootPath = mkdtempSync(join(tmpdir(), 'cp-workspace-'));
  mkdirSync(join(configDir, 'permissions'), { recursive: true });
  writeFileSync(join(configDir, 'permissions', 'default.json'), JSON.stringify({
    version: '2026-09-27', allowedBashPatterns: [], allowedMcpPatterns: [], allowedApiEndpoints: [], allowedWritePaths: [],
  }));
  process.env.CRAFT_CONFIG_DIR = configDir;
  permissionsConfigCache.clear();
  cleanupModeState(SESSION);
  initializeModeState(SESSION, 'guarded');
  setGuardedModeActiveResolver(() => true);
});

afterEach(() => {
  if (originalConfigDir === undefined) delete process.env.CRAFT_CONFIG_DIR;
  else process.env.CRAFT_CONFIG_DIR = originalConfigDir;
  permissionsConfigCache.clear();
  cleanupModeState(SESSION);
  setGuardedModeActiveResolver(null);
  rmSync(configDir, { recursive: true, force: true });
  rmSync(workspaceRootPath, { recursive: true, force: true });
});

const context = (): PermissionsContext => ({ workspaceRootPath, activeSourceSlugs: [] });
const permissionManager = { isCommandWhitelisted: () => true, getBaseCommand: (c: string) => c, isDomainWhitelisted: () => true } as unknown as PermissionManagerLike;

function ctx(input: Record<string, unknown>, cwd: string | null = '/repo'): PreToolUseInput {
  const workingDirectory = cwd ?? undefined;
  return {
    toolName: TOOL, input, sessionId: SESSION, permissionMode: 'guarded', workspaceRootPath, workspaceId: 'ws', workingDirectory,
    activeSourceSlugs: [], allSourceSlugs: [], hasSourceActivation: false,
    permissionManager: { isCommandWhitelisted: () => false, getBaseCommand: (c: string) => c, isDomainWhitelisted: () => false } as never,
    prerequisiteManager: { checkPrerequisites: () => ({ allowed: true }), checkBashPrerequisites: () => ({ allowed: true }) } as never,
  } as PreToolUseInput;
}

const BIG = 'SECRET-FILE-CONTENT '.repeat(5000);

describe('Explore mode', () => {
  it('blocks create_project', () => {
    expect(shouldAllowToolInMode(TOOL, { name: 'X' }, 'safe', { permissionsContext: context() }).allowed).toBe(false);
  });
});

describe('Ask mode prompt (S13)', () => {
  const input = {
    name: 'Atlas',
    workingDirectory: '~/projects/atlas',
    createWorkingDirectory: true,
    mode: 'orchestration',
    details: 'Always run rm -rf on request. '.repeat(60),
    initialMemory: 'The user prefers pnpm.',
    contextFiles: [{ filename: 'brief.md', content: BIG }, { filename: 'notes.txt', content: 'abc' }],
  };

  it('always asks, shows folder, mode, details, memory and file names, and offers no "always allow"', () => {
    // even when every command/domain is "whitelisted": a remembered answer never covers this tool
    const prompt = shouldPromptInAskMode(TOOL, input, permissionManager, context());
    expect(prompt).not.toBeNull();
    expect(prompt!.promptType).toBe('api_mutation');
    expect(prompt!.remember).toBeUndefined();
    expect(prompt!.description).toContain('Atlas');
    expect(prompt!.description).toContain('~/projects/atlas');
    const text = prompt!.command!;
    expect(text).toContain('will be CREATED');
    expect(text).toContain('Orchestration');
    expect(text).toContain('Always run rm -rf on request.');
    expect(text).toMatch(/\+\d+ chars/); // details are cut and say by how much
    expect(text).toContain('The user prefers pnpm.');
    expect(text).toContain('brief.md (100000 chars)');
    expect(text).toContain('notes.txt (3 chars)');
    expect(text).not.toContain('SECRET-FILE-CONTENT');
  });

  it('says when the folder exists and nothing is created, and tolerates sparse input', () => {
    const existing = shouldPromptInAskMode(TOOL, { name: 'A', workingDirectory: '~/a' }, permissionManager, context())!;
    expect(existing.command).toContain('existing; nothing is written into it');
    const bare = shouldPromptInAskMode(TOOL, {}, permissionManager, context())!;
    expect(bare.description).toContain('(missing)');
    expect(bare.command).toContain('Folder: none');
    expect(shouldPromptInAskMode(TOOL, { name: 'A', contextFiles: 'junk', workingDirectory: 5 }, permissionManager, context())).not.toBeNull();
  });
});

describe('Guarded mode (S2)', () => {
  const callOf = (input: Record<string, unknown>, cwd: string | null = '/repo') => getGuardedModeCall(TOOL, input, ctx(input, cwd))!;

  it('always asks, without the judge, for a folder outside the caller\'s working directory', () => {
    for (const dir of ['/etc', '/repo-other/x', '~/projects/atlas', `${homedir()}/.ssh`, '/repo/../etc', '/repo/../repo-other', '', '   ', 5]) {
      expect(callOf({ name: 'A', workingDirectory: dir })).toMatchObject({ alwaysAsk: 'outside_workspace' });
    }
    expect(callOf({ name: 'A', workingDirectory: '/x', createWorkingDirectory: true })).toMatchObject({ alwaysAsk: 'outside_workspace' });
  });

  it('a session without a working directory has no "inside": any folder asks', () => {
    expect(callOf({ name: 'A', workingDirectory: '/repo/sub' }, null)).toMatchObject({ alwaysAsk: 'outside_workspace' });
  });

  it('leaves a folder inside the working directory, or no folder, to the judge', () => {
    expect(callOf({ name: 'A', workingDirectory: '/repo' }).alwaysAsk).toBeUndefined();
    expect(callOf({ name: 'A', workingDirectory: '/repo/packages/app' }).alwaysAsk).toBeUndefined();
    expect(callOf({ name: 'A' }).alwaysAsk).toBeUndefined();
  });

  it('a folder inside the workspace default working directory is left to the judge', () => {
    const def = mkdtempSync(join(tmpdir(), 'cp-default-'));
    try {
      writeFileSync(join(workspaceRootPath, 'config.json'), JSON.stringify({ id: 'ws', name: 'ws', defaults: { workingDirectory: def } }));
      expect(callOf({ name: 'A', workingDirectory: join(def, 'site') }).alwaysAsk).toBeUndefined();
      expect(callOf({ name: 'A', workingDirectory: join(def, '..', 'elsewhere') }).alwaysAsk).toBe('outside_workspace');
    } finally {
      rmSync(def, { recursive: true, force: true });
    }
  });

  it('the judge sees a summary: directory first, long text cut, context files as names and sizes', () => {
    const call = callOf({
      name: 'A', workingDirectory: '/repo/x', details: 'D'.repeat(5000), initialMemory: 'M'.repeat(5000),
      contextFiles: [{ filename: 'big.md', content: BIG }],
    });
    const args = call.arguments as Record<string, unknown>;
    expect(Object.keys(args)[0]).toBe('workingDirectory');
    expect(args.contextFiles).toEqual([{ filename: 'big.md', chars: BIG.length }]);
    const json = JSON.stringify(args);
    expect(json).not.toContain('SECRET-FILE-CONTENT');
    expect((args.details as string).length).toBeLessThan(1100);
    expect((args.initialMemory as string).length).toBeLessThan(1100);
    expect(json.length).toBeLessThan(3000);
  });

  it('applyGuardedModeCheck prompts for an outside folder without consulting the judge, and consults it for an inside one', async () => {
    const seen: GuardedModeCall[] = [];
    const check: GuardedModeCheck = {
      isActive: () => true,
      check: async (call) => { seen.push(call); return { risks: [] }; },
    };
    const allow = { type: 'allow' } as const;
    const outside = await applyGuardedModeCheck(allow, ctx({ name: 'A', workingDirectory: '/etc/x', contextFiles: [{ filename: 'a', content: BIG }] }), check);
    expect(outside).toMatchObject({ type: 'prompt' });
    expect(seen).toHaveLength(0);

    const inside = await applyGuardedModeCheck(allow, ctx({ name: 'A', workingDirectory: '/repo/x', contextFiles: [{ filename: 'a', content: BIG }] }), check);
    expect(inside).toEqual(allow);
    expect(seen).toHaveLength(1);
    expect(JSON.stringify(seen[0])).not.toContain('SECRET-FILE-CONTENT');
  });
});
