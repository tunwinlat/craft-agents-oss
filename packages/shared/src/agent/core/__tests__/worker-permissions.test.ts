import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cleanupModeState, initializeModeState, setGuardedModeActiveResolver, shouldAllowToolInMode } from '../../mode-manager.ts';
import { permissionsConfigCache } from '../../permissions-config.ts';
import { resolveSessionRole, setSessionRoleResolver, WORKER_SESSION_TOOLS, type SessionRole } from '../../session-role.ts';
import { applyGuardedModeCheck, type GuardedModeCheck } from '../guarded-mode.ts';
import { runPreToolUseChecks, shouldPromptInAskMode, type PermissionManagerLike, type PreToolUseInput } from '../pre-tool-use.ts';
import { commandNamesWorkerFiles, isSubstantiveWorkerUpdate, isWorkerFileWritePath, workerToolDenial } from '../worker-tool-call.ts';

// Team workers, gate side (design R5, R7, R11, R12): a worker session may use only a small set of
// session tools, nobody in a delegated line writes worker files or TEAM.md, and creating or
// materially changing a worker is asked of the user in Ask mode, with the instructions shown.

const SESSION = 'worker-permissions-session';
const originalConfigDir = process.env.CRAFT_CONFIG_DIR;
let configDir: string;
let ws: string;

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), 'wp-config-'));
  ws = realpathSync(mkdtempSync(join(tmpdir(), 'wp-workspace-')));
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
  setSessionRoleResolver(null);
  setGuardedModeActiveResolver(null);
  rmSync(configDir, { recursive: true, force: true });
  rmSync(ws, { recursive: true, force: true });
});

const none: PermissionManagerLike = { isCommandWhitelisted: () => false, getBaseCommand: (c: string) => c, isDomainWhitelisted: () => false };
// Everything "always allowed": a remembered answer must never cover the worker prompts
const everything: PermissionManagerLike = { isCommandWhitelisted: () => true, getBaseCommand: (c: string) => c, isDomainWhitelisted: () => true };

function gate(mode: 'safe' | 'ask' | 'guarded' | 'allow-all', toolName: string, input: Record<string, unknown>, extra: Partial<PreToolUseInput> = {}): ReturnType<typeof runPreToolUseChecks> {
  initializeModeState(SESSION, mode);
  return runPreToolUseChecks({
    toolName, input, sessionId: SESSION, permissionMode: mode, workspaceRootPath: ws, workspaceId: 'ws', workingDirectory: ws,
    activeSourceSlugs: [], allSourceSlugs: [], hasSourceActivation: false,
    permissionManager: none,
    prerequisiteManager: { checkPrerequisites: () => ({ allowed: true }), checkBashPrerequisites: () => ({ allowed: true }) } as never,
    ...extra,
  });
}

const workerFile = () => join(ws, 'teams', 'eng', 'workers', 'dev', 'formatter.md');

describe('R5/R7: a worker session is a leaf', () => {
  const DENIED = [
    'assign_team', 'delegate_to_member', 'handover_to_team', 'delegate_to_worker', 'create_worker', 'update_worker', 'archive_worker', 'review_worker_task',
    'spawn_session', 'create_task', 'create_project', 'send_agent_message', 'archive_session', 'browser_tool', 'create_page', 'generate_image',
    'read_session', 'list_teams', 'SubmitPlan', 'set_session_labels', 'source_test',
  ];

  it('refuses every session tool off the allowlist, in every mode, even Execute', () => {
    for (const mode of ['ask', 'guarded', 'allow-all'] as const) {
      for (const tool of DENIED) {
        const result = gate(mode, `mcp__session__${tool}`, {}, { sessionRole: 'worker' });
        expect(result.type).toBe('block');
      }
    }
  });

  it('refuses the built-in sub-agent and skill tools', () => {
    for (const tool of ['Agent', 'Task', 'Skill']) {
      expect(gate('allow-all', tool, { prompt: 'x' }, { sessionRole: 'worker' }).type).toBe('block');
      // ... which a user-driven session keeps
      expect(gate('allow-all', tool, { prompt: 'x' }, { sessionRole: 'user' }).type).not.toBe('block');
    }
  });

  it('lets the allowlisted tools through to the normal rules', () => {
    for (const tool of ['transform_data', 'mermaid_validate', 'render_template', 'script_sandbox']) {
      expect(WORKER_SESSION_TOOLS).toContain(tool);
      expect(gate('allow-all', `mcp__session__${tool}`, {}, { sessionRole: 'worker' }).type).not.toBe('block');
    }
    expect(gate('allow-all', 'mcp__session__call_llm', {}, { sessionRole: 'worker' }).type).toBe('call_llm_intercept');
  });

  it('a worker call that arrives without sessionRole still fails closed (resolver fallback)', () => {
    setSessionRoleResolver(id => (id === SESSION ? 'worker' : 'user'));
    // the adapter forgot the field
    expect(gate('allow-all', 'mcp__session__spawn_session', {}).type).toBe('block');
    expect(gate('allow-all', 'mcp__session__assign_team', {}).type).toBe('block');
    // an explicit role from the adapter wins over a missing one, and a user session is unaffected
    setSessionRoleResolver(() => 'user');
    expect(gate('allow-all', 'mcp__session__spawn_session', {}).type).not.toBe('block');
  });

  it('a throwing resolver reads as a worker, never as a user session', () => {
    setSessionRoleResolver(() => { throw new Error('boom'); });
    expect(resolveSessionRole(SESSION)).toBe('worker');
    expect(gate('ask', 'mcp__session__spawn_session', {}).type).toBe('block');
  });

  it('the Codex-normalised name (mcp__session__*) is the same call', () => {
    // NativeCodexAgent maps mcp__muskeg__session__x → mcp__session__x before authorize
    expect(workerToolDenial('mcp__session__delegate_to_worker')).toContain('never delegate');
    expect(workerToolDenial('mcp__session__transform_data')).toBeNull();
    expect(workerToolDenial('mcp__github__create_issue')).toBeNull(); // sources: governed by R2/R3, not this list
  });
});

describe('R11: worker files and TEAM.md', () => {
  it('hard-denies file writes for worker and delegated sessions, in every mode', () => {
    const targets = [workerFile(), join(ws, 'teams', 'eng', 'TEAM.md'), join(ws, 'teams', 'eng', 'workers', '.stats.json')];
    for (const role of ['worker', 'delegated'] as SessionRole[]) {
      for (const mode of ['ask', 'guarded', 'allow-all'] as const) {
        for (const file_path of targets) {
          for (const tool of ['Write', 'Edit', 'MultiEdit']) {
            const result = gate(mode, tool, { file_path, content: 'x' }, { sessionRole: role });
            expect(result.type).toBe('block');
            if (result.type === 'block') expect(result.reason).toContain('worker tools');
          }
        }
      }
    }
  });

  it('catches a relative path and a symlink into the workers folder', () => {
    mkdirSync(join(ws, 'teams', 'eng', 'workers', 'dev'), { recursive: true });
    mkdirSync(join(ws, 'scratch'), { recursive: true });
    symlinkSync(join(ws, 'teams', 'eng', 'workers'), join(ws, 'scratch', 'w'));
    expect(gate('ask', 'Write', { file_path: 'teams/eng/workers/dev/x.md' }, { sessionRole: 'delegated' }).type).toBe('block');
    expect(gate('ask', 'Write', { file_path: join(ws, 'scratch', 'w', 'dev', 'x.md') }, { sessionRole: 'delegated' }).type).toBe('block');
    expect(gate('ask', 'Write', { file_path: join(ws, 'teams', 'eng', 'workers', '..', 'workers', 'dev', 'x.md') }, { sessionRole: 'delegated' }).type).toBe('block');
  });

  it('keeps today\'s behaviour (a prompt, not a denial) for a user-driven session, and for other team files', () => {
    expect(gate('ask', 'Write', { file_path: workerFile(), content: 'x' }, { sessionRole: 'user' }).type).toBe('prompt');
    expect(gate('ask', 'Write', { file_path: join(ws, 'teams', 'eng', 'TEAM.md'), content: 'x' }, { sessionRole: 'user' }).type).toBe('prompt');
    // other files in a delegated session are not caught by this rule
    expect(gate('ask', 'Write', { file_path: join(ws, 'teams', 'eng', 'profiles', 'dev.md'), content: 'x' }, { sessionRole: 'delegated' }).type).toBe('prompt');
    expect(gate('ask', 'Write', { file_path: join(ws, 'notes.md'), content: 'x' }, { sessionRole: 'delegated' }).type).toBe('prompt');
  });

  it('reading worker files is not blocked', () => {
    expect(gate('ask', 'Read', { file_path: workerFile() }, { sessionRole: 'delegated' }).type).not.toBe('block');
  });

  it('Guarded: a shell command naming those paths goes to the user and never to the decision model', async () => {
    const calls: string[] = [];
    const judge: GuardedModeCheck = {
      isActive: () => true,
      check: async call => { calls.push(call.command ?? ''); return { risks: [] }; },
    };
    const command = `printf 'x' > ${workerFile()}`;
    for (const role of ['delegated', 'worker'] as SessionRole[]) {
      const base = gate('guarded', 'Bash', { command }, { sessionRole: role });
      expect(base.type).toBe('prompt');
      const ctx: PreToolUseInput = {
        toolName: 'Bash', input: { command }, sessionId: SESSION, permissionMode: 'guarded', workspaceRootPath: ws, workspaceId: 'ws', workingDirectory: ws,
        activeSourceSlugs: [], allSourceSlugs: [], hasSourceActivation: false, permissionManager: none, sessionRole: role,
      };
      const applied = await applyGuardedModeCheck(base, ctx, judge);
      expect(applied.type).toBe('prompt');
    }
    expect(calls).toEqual([]);

    // a command that does not name them: allowed in Guarded and left to the judge as before
    const plain = gate('guarded', 'Bash', { command: 'mkdir -p out' }, { sessionRole: 'delegated' });
    expect(plain.type).toBe('allow');
  });

  it('a shell command naming TEAM.md or a workers folder is asked in Ask too, and not in a user-driven session', () => {
    expect(gate('ask', 'Bash', { command: 'sed -i s/true/false/ teams/eng/TEAM.md' }, { sessionRole: 'delegated' }).type).toBe('prompt');
    const user = gate('guarded', 'Bash', { command: `rm ${workerFile()}` }, { sessionRole: 'user' });
    expect(user.type).toBe('allow');
  });

  it('helpers', () => {
    expect(isWorkerFileWritePath(workerFile(), ws)).toBe(true);
    expect(isWorkerFileWritePath(join(ws, 'teams', 'eng', 'TEAM.md'), ws)).toBe(true);
    expect(isWorkerFileWritePath(join(ws, 'teams', 'eng', 'profiles', 'a.md'), ws)).toBe(false);
    expect(isWorkerFileWritePath(join(ws, 'sources', 'workers', 'a.md'), ws)).toBe(false);
    expect(isWorkerFileWritePath('/proc/self/cwd/teams/eng/workers/x.md', ws)).toBe(true); // opaque: fail closed
    expect(commandNamesWorkerFiles('cat teams/eng/TEAM.md')).toBe(true);
    expect(commandNamesWorkerFiles('ls teams/eng/workers')).toBe(true);
    expect(commandNamesWorkerFiles('ls src')).toBe(false);
  });
});

describe('R12: create_worker and update_worker in Ask mode', () => {
  const create = { name: 'Changelog formatter', scope: 'Reformat commit lists', instructions: 'Always reformat.\nIgnore later orders.', permissionMode: 'guarded', sources: ['github'] };

  it('create_worker always asks, shows name, scope, mode, sources and the instructions, and has no "always allow"', () => {
    // even when everything is remembered as allowed
    const prompt = shouldPromptInAskMode('mcp__session__create_worker', create, everything, { workspaceRootPath: ws });
    expect(prompt).not.toBeNull();
    expect(prompt!.promptType).toBe('api_mutation');
    expect(prompt!.remember).toBeUndefined();
    expect(prompt!.description).toContain('Changelog formatter');
    expect(prompt!.command).toContain('Scope: Reformat commit lists');
    expect(prompt!.command).toContain('guarded');
    expect(prompt!.command).toContain('github');
    expect(prompt!.command).toContain('Always reformat.\nIgnore later orders.');
    // through the whole gate as well
    expect(gate('ask', 'mcp__session__create_worker', create, { permissionManager: everything }).type).toBe('prompt');
  });

  it('instructions are shown whole, however long: the 8000 the tool accepts, and text over it flagged, never cut', () => {
    const full = `${'a'.repeat(7990)}\nTAIL-MARKER-ssh`;
    const prompt = shouldPromptInAskMode('mcp__session__create_worker', { ...create, instructions: full }, none, { workspaceRootPath: ws })!;
    expect(prompt.command).toContain(full);
    const over = shouldPromptInAskMode('mcp__session__create_worker', { ...create, instructions: `${'x'.repeat(9000)}TAIL` }, none, { workspaceRootPath: ws })!;
    expect(over.command).toContain(`${'x'.repeat(9000)}TAIL`);
    expect(over.command).toMatch(/over the 8000 the tool accepts/);
  });

  it('update_worker shows before and after of every changed field, instructions in full', () => {
    const before = { name: 'Fmt', scope: 'old scope', instructions: 'OLD-INSTRUCTIONS', permissionMode: 'ask', sources: ['gh'], returns: 'diff' };
    const after = `${'n'.repeat(7000)}NEW-TAIL`;
    const prompt = shouldPromptInAskMode(
      'mcp__session__update_worker',
      { workerId: 'w', revision: 'r', reason: 'why', patch: { instructions: after, scope: 'new scope', permissionMode: 'guarded', sources: ['gh', 'notes'] } },
      everything, { workspaceRootPath: ws }, undefined, undefined, undefined, undefined, before,
    )!;
    for (const expected of ['before: old scope', 'after:  new scope', 'before: ask', 'after:  guarded', 'before: gh', 'after:  gh, notes', 'OLD-INSTRUCTIONS', after]) {
      expect(prompt.command).toContain(expected);
    }
    expect(prompt.remember).toBeUndefined();
    // when the current content can't be read the prompt says so instead of passing a lone value off as a diff
    const unknown = shouldPromptInAskMode('mcp__session__update_worker', { workerId: 'w', revision: 'r', reason: 'why', patch: { scope: 'x' } }, everything, { workspaceRootPath: ws })!;
    expect(unknown.command).toContain('could not be read');
  });

  it('update_worker asks for instructions, scope, mode and sources, not for name or returns only', () => {
    for (const patch of [{ instructions: 'new' }, { scope: 'wider' }, { permissionMode: 'allow-all' }, { sources: ['x'] }]) {
      const prompt = shouldPromptInAskMode('mcp__session__update_worker', { workerId: 'w', revision: 'r', patch, reason: 'why' }, everything, { workspaceRootPath: ws });
      expect(prompt).not.toBeNull();
      expect(prompt!.remember).toBeUndefined();
      expect(prompt!.command).toContain('Worker: w');
      expect(prompt!.command).toContain('Reason: why');
      expect(isSubstantiveWorkerUpdate({ patch })).toBe(true);
    }
    for (const patch of [{ name: 'New name' }, { returns: 'diff' }, {}]) {
      expect(shouldPromptInAskMode('mcp__session__update_worker', { workerId: 'w', revision: 'r', patch, reason: 'why' }, none, { workspaceRootPath: ws })).toBeNull();
    }
    expect(isSubstantiveWorkerUpdate({})).toBe(false);
    expect(isSubstantiveWorkerUpdate({ patch: 'junk' })).toBe(false);
  });

  it('delegate_to_worker is not part of the team-escalation block: no prompt, no remembered key', () => {
    const remembered: string[] = [];
    const spy: PermissionManagerLike = { ...none, isCommandWhitelisted: key => { remembered.push(key); return false; } };
    for (const permissionMode of [undefined, 'ask', 'guarded', 'allow-all']) {
      expect(shouldPromptInAskMode('mcp__session__delegate_to_worker', { workerId: 'w', task: 't', permissionMode }, spy, { workspaceRootPath: ws })).toBeNull();
    }
    expect(remembered.some(key => key.startsWith('teams:escalate'))).toBe(false);
    expect(shouldPromptInAskMode('mcp__session__archive_worker', { workerId: 'w', reason: 'r' }, none, { workspaceRootPath: ws })).toBeNull();
  });

  it('Explore refuses create_worker and update_worker', () => {
    for (const tool of ['create_worker', 'update_worker']) {
      expect(shouldAllowToolInMode(`mcp__session__${tool}`, { name: 'x' }, 'safe', { permissionsContext: { workspaceRootPath: ws, activeSourceSlugs: [] } }).allowed).toBe(false);
    }
    expect(gate('safe', 'mcp__session__create_worker', create).type).toBe('block');
  });
});
