import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUILTIN_TOOL_NAMES } from '@anthropic-ai/claude-agent-sdk';
import { symlinkSync } from 'node:fs';
import { cleanupModeState, initializeModeState, setGuardedModeActiveResolver } from '../../mode-manager.ts';
import { permissionsConfigCache } from '../../permissions-config.ts';
import { setSessionRoleResolver } from '../../session-role.ts';
import { applyGuardedModeCheck, type GuardedModeCheck } from '../guarded-mode.ts';
import { runPreToolUseChecks, type PermissionManagerLike, type PreToolUseInput } from '../pre-tool-use.ts';
import { commandNamesWorkerFiles, WORKER_ALLOWED_BUILTINS, WORKER_DISALLOWED_SDK_BUILTINS, workerToolDenial } from '../worker-tool-call.ts';
import { CODEX_EXPLORE_PROFILE, CODEX_WORKSPACE_PROFILE, codexPermissionProfiles } from '../../native-codex-agent.ts';

// Fixes for the security review of team workers (gate side): default-deny built-ins, R11 shell and
// path matching, the Codex teams/ read-only entry. The review's own proofs are in worker-sec-proofs.

describe('R7: worker built-ins are default-deny', () => {
  it('every SDK built-in is classified: allowed or disallowed for workers (a new SDK tool fails here until it is)', () => {
    const unclassified = [...BUILTIN_TOOL_NAMES].filter(name => !WORKER_ALLOWED_BUILTINS.has(name) && !WORKER_DISALLOWED_SDK_BUILTINS.includes(name));
    expect(unclassified).toEqual([]);
    expect(WORKER_DISALLOWED_SDK_BUILTINS.filter(name => WORKER_ALLOWED_BUILTINS.has(name))).toEqual([]);
  });

  it('the gate refuses everything off the allowlist, including tools that do not exist yet', () => {
    for (const tool of ['Workflow', 'SendMessage', 'CronCreate', 'CronDelete', 'ScheduleWakeup', 'TaskCreate', 'TaskStop', 'RemoteTrigger', 'PushNotification', 'EnterWorktree', 'Agent', 'Skill', 'FutureSdkTool']) {
      expect({ tool, denied: workerToolDenial(tool) !== null }).toEqual({ tool, denied: true });
    }
    for (const tool of ['Read', 'Glob', 'Grep', 'LSP', 'WebFetch', 'WebSearch', 'Bash', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'TodoWrite', 'ToolSearch', 'ReadMcpResourceTool', 'Monitor', 'Find', 'Ls', 'mcp__gh__list_issues', 'mcp__session__decide']) {
      expect({ tool, denied: workerToolDenial(tool) !== null }).toEqual({ tool, denied: false });
    }
  });

  it("a Claude worker session starts with the SDK's agent-starting built-ins disallowed", () => {
    const source = readFileSync(join(import.meta.dir, '..', '..', 'claude-agent.ts'), 'utf8');
    expect(source).toContain("if (resolveSessionRole(sessionId) === 'worker')");
    expect(source).toContain('WORKER_DISALLOWED_SDK_BUILTINS');
    for (const tool of ['Workflow', 'SendMessage', 'CronCreate', 'ScheduleWakeup', 'RemoteTrigger', 'PushNotification', 'EnterWorktree', 'TaskCreate']) {
      expect(WORKER_DISALLOWED_SDK_BUILTINS).toContain(tool);
    }
  });
});

describe('R7: PowerShell is not a worker tool (the gate has no PowerShell handling)', () => {
  it('is denied by workerToolDenial and by the gate for a worker in Ask, Guarded and Execute', () => {
    expect(workerToolDenial('PowerShell')).not.toBeNull();
    expect(WORKER_ALLOWED_BUILTINS.has('PowerShell')).toBe(false);
    expect(WORKER_DISALLOWED_SDK_BUILTINS).toContain('PowerShell');
    const none: PermissionManagerLike = { isCommandWhitelisted: () => false, getBaseCommand: (c: string) => c, isDomainWhitelisted: () => false };
    for (const mode of ['ask', 'guarded', 'allow-all'] as const) {
      initializeModeState('ps-session', mode);
      const result = runPreToolUseChecks({
        toolName: 'PowerShell', input: { command: "Set-Content teams/eng/TEAM.md 'x'" }, sessionId: 'ps-session', permissionMode: mode,
        workspaceRootPath: '/ws', workspaceId: 'ws', activeSourceSlugs: [], allSourceSlugs: [], hasSourceActivation: false,
        permissionManager: none, sessionRole: 'worker',
      } as PreToolUseInput);
      expect({ mode, type: result.type }).toEqual({ mode, type: 'block' });
      cleanupModeState('ps-session');
    }
  });
});

describe('R11: shell matching sees through quoting and covers everything under teams/', () => {
  it.each([
    `printf x > tea''ms/eng/wor""kers/dev/f.md`,
    `echo x > teams/eng/TE""AM.md`,
    `echo x > Teams/Eng/TEAM.MD`,
    `sed -i s/a/b/ teams/eng/charter.txt`,
    `tee 'teams'/eng/notes.md <<< x`,
    `cp x tea\\ms/eng/y`,
  ])('names a team path: %s', command => {
    expect(commandNamesWorkerFiles(command)).toBe(true);
  });

  it('leaves unrelated commands alone', () => {
    expect(commandNamesWorkerFiles('ls src && git status')).toBe(false);
    expect(commandNamesWorkerFiles('echo "the teams meet on friday"')).toBe(false);
  });
});

describe('R11: Guarded sends a delegated session\'s shell write under teams/ to the user, never the decision model', () => {
  const SESSION = 'worker-sec-fixes-session';
  const originalConfigDir = process.env.CRAFT_CONFIG_DIR;
  let configDir: string;
  let ws: string;

  beforeEach(() => {
    configDir = mkdtempSync(join(tmpdir(), 'wsf-config-'));
    ws = realpathSync(mkdtempSync(join(tmpdir(), 'wsf-workspace-')));
    mkdirSync(join(configDir, 'permissions'), { recursive: true });
    writeFileSync(join(configDir, 'permissions', 'default.json'), JSON.stringify({
      version: '2026-09-27', allowedBashPatterns: [], allowedMcpPatterns: [], allowedApiEndpoints: [], allowedWritePaths: [],
    }));
    process.env.CRAFT_CONFIG_DIR = configDir;
    permissionsConfigCache.clear();
    cleanupModeState(SESSION);
    setSessionRoleResolver(null);
    setGuardedModeActiveResolver(() => true);
  });
  afterEach(() => {
    if (originalConfigDir === undefined) delete process.env.CRAFT_CONFIG_DIR;
    else process.env.CRAFT_CONFIG_DIR = originalConfigDir;
    permissionsConfigCache.clear();
    cleanupModeState(SESSION);
    setGuardedModeActiveResolver(null);
    rmSync(configDir, { recursive: true, force: true });
    rmSync(ws, { recursive: true, force: true });
  });

  const none: PermissionManagerLike = { isCommandWhitelisted: () => false, getBaseCommand: (c: string) => c, isDomainWhitelisted: () => false };

  async function guarded(command: string, sessionRole: 'user' | 'delegated' | 'worker') {
    initializeModeState(SESSION, 'guarded');
    let judged = 0;
    const check: GuardedModeCheck = { isActive: () => true, check: async () => { judged++; return { risk: 'reversible', reason: 'ok' }; } } as never;
    const ctx: PreToolUseInput = {
      toolName: 'Bash', input: { command }, sessionId: SESSION, permissionMode: 'guarded', workspaceRootPath: ws, workspaceId: 'ws', workingDirectory: ws,
      activeSourceSlugs: [], allSourceSlugs: [], hasSourceActivation: false, permissionManager: none, sessionRole,
      prerequisiteManager: { checkPrerequisites: () => ({ allowed: true }), checkBashPrerequisites: () => ({ allowed: true }) } as never,
    };
    const final = await applyGuardedModeCheck(runPreToolUseChecks(ctx), ctx, check);
    return { type: final.type, judged };
  }

  it('asks the user for a write that names teams/ (quoted, any case), without consulting the decision model', async () => {
    for (const role of ['delegated', 'worker'] as const) {
      for (const command of [`echo x > teams/eng/notes.md`, `printf x > tea''ms/eng/wor""kers/dev/f.md`, `echo x > Teams/Eng/team.MD`]) {
        expect({ role, command, ...(await guarded(command, role)) }).toEqual({ role, command, type: 'prompt', judged: 0 });
      }
    }
  });

  it('a user-driven session is unaffected (the decision model judges as before)', async () => {
    const result = await guarded('echo x > teams/eng/notes.md', 'user');
    expect(result.judged).toBeGreaterThan(0);
  });
});

describe('R11 in Native Codex: teams/ is a read-only entry in the sandbox profiles of delegated sessions', () => {
  it('adds a read entry for each read-only path after the grants, in both profiles, and nothing when none is given', () => {
    const roots = { cwd: '/work/space', plans: '/s/plans', data: '/s/data', tmp: '/s/tmp' };
    const plain = codexPermissionProfiles(roots) as Record<string, { filesystem: Record<string, string> }>;
    expect(plain[CODEX_WORKSPACE_PROFILE]!.filesystem['/work/space/teams']).toBeUndefined();
    const closed = codexPermissionProfiles({ ...roots, readOnlyPaths: ['/work/space/teams'] }) as Record<string, { filesystem: Record<string, string> }>;
    for (const id of [CODEX_WORKSPACE_PROFILE, CODEX_EXPLORE_PROFILE]) {
      expect(closed[id]!.filesystem['/work/space/teams']).toBe('read');
    }
    expect(closed[CODEX_WORKSPACE_PROFILE]!.filesystem['/work/space']).toBe('write');
    const keys = Object.keys(closed[CODEX_WORKSPACE_PROFILE]!.filesystem);
    expect(keys.indexOf('/work/space/teams')).toBeGreaterThan(keys.indexOf('/work/space'));
  });

  it('a working directory inside teams/ (or teams/ itself, or a symlink to it) gets no write grant, so the read entry holds', () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'wsf-cwd-')));
    try {
      const teams = join(base, 'ws', 'teams');
      const inner = join(teams, 'eng', 'workers', 'dev');
      mkdirSync(inner, { recursive: true });
      const link = join(base, 'link-to-inner');
      symlinkSync(inner, link, 'dir');
      const outside = join(base, 'project');
      mkdirSync(outside);
      const profile = (cwd: string) => (codexPermissionProfiles({ cwd, plans: '/s/plans', data: '/s/data', tmp: '/s/tmp', readOnlyPaths: [teams] }) as Record<string, { filesystem: Record<string, string> }>)[CODEX_WORKSPACE_PROFILE]!.filesystem;
      for (const cwd of [inner, teams, join(teams, 'eng'), link]) {
        const fs = profile(cwd);
        expect({ cwd, write: fs[cwd] }).toEqual({ cwd, write: cwd === link || cwd === inner || cwd === teams ? (cwd === teams ? 'read' : undefined) : undefined });
        expect(Object.values(fs).filter(v => v === 'write').sort()).toEqual(['write', 'write', 'write']); // plans, data, tmp only
        expect(fs[teams]).toBe('read');
      }
      // a cwd outside teams/ keeps its grant; a sibling whose name merely starts with "teams" does too
      expect(profile(outside)[outside]).toBe('write');
      const lookalike = join(base, 'ws', 'teams-archive');
      mkdirSync(lookalike);
      expect(profile(lookalike)[lookalike]).toBe('write');
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
