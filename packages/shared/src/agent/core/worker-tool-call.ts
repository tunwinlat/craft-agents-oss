/**
 * Gate helpers for team workers (docs/design/team-workers.md R5, R7, R11, R12): which session tools
 * a worker session may not call, which paths agents in a delegated line may not write, and the Ask
 * prompt for `create_worker` / `update_worker`. Pure, so every adapter and the tests share them.
 */
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createPathCache, resolvePhysical } from './physical-path.ts';
import { WORKER_SESSION_TOOLS } from '../session-role.ts';

export const CREATE_WORKER_TOOL = 'mcp__session__create_worker';
export const UPDATE_WORKER_TOOL = 'mcp__session__update_worker';

/** Tools that start, change or reach into delegation: denied for a worker whatever else is allowed (R5). */
const WORKER_DENIED_NAMES = new Set([
  'assign_team', 'delegate_to_member', 'handover_to_team',
  'delegate_to_worker', 'create_worker', 'update_worker', 'archive_worker', 'review_worker_task',
]);

/**
 * Built-in tools a worker may use (R7): default-deny. Everything not listed here and not an
 * `mcp__*` tool (a source or a session tool, judged separately) is refused, including tools a future
 * SDK adds. Names are the Claude Agent SDK's, plus the ones Pi and Codex arrive as (PI_TOOL_NAME_MAP;
 * Codex shell and patches reach the gate as Bash, Write and Edit). The SDK's agent-starting and
 * session-reaching built-ins (Agent, Workflow, SendMessage, Cron*, ScheduleWakeup, Task*,
 * RemoteTrigger, PushNotification, EnterWorktree, ...) are deliberately absent, and so is PowerShell:
 * the gate has no PowerShell handling (no read-only check, no R11 path match), so a worker could write
 * TEAM.md with it in Ask or Guarded.
 */
export const WORKER_ALLOWED_BUILTINS: ReadonlySet<string> = new Set([
  'Read', 'Glob', 'Grep', 'Find', 'Ls', 'LSP', 'WebFetch', 'WebSearch',
  'Bash', 'Monitor', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit',
  'TodoWrite', 'ToolSearch', 'ListMcpResourcesTool', 'ReadMcpResourceTool', 'ReadMcpResourceDirTool',
]);

/**
 * Claude SDK built-ins a worker session is started without (`disallowedTools`): every SDK built-in not
 * in WORKER_ALLOWED_BUILTINS. A test compares both lists with the SDK's BUILTIN_TOOL_NAMES, so a
 * tool the SDK adds fails it until it is classified here. The gate's default-deny holds either way.
 */
export const WORKER_DISALLOWED_SDK_BUILTINS: readonly string[] = [
  'Agent', 'Artifact', 'AskUserQuestion', 'ClaudeDesign', 'CronCreate', 'CronDelete', 'CronList', 'EndConversation',
  'EnterPlanMode', 'EnterWorktree', 'ExitPlanMode', 'ExitWorktree', 'ListAgents', 'OfferChromeSetup', 'Projects',
  'propose_skills', 'ProposeGoal', 'PushNotification', 'ReadNotifications', 'RemoteTrigger', 'ReportFindings',
  'ScheduleWakeup', 'SendFeedback', 'SendMessage', 'SendUserFile', 'SendUserMessage', 'ShareOnboardingGuide',
  'PowerShell', 'ShowOnboardingRolePicker', 'Skill', 'SubagentHandback', 'TaskCreate', 'TaskGet', 'TaskList', 'TaskStop',
  'TaskUpdate', 'WaitForMcpServers', 'Workflow',
];

/**
 * Why a worker session may not call `toolName`, or null when it may (it may still be refused by the
 * mode and source rules). `mcp__session__*` is default-deny outside WORKER_SESSION_TOOLS.
 */
export function workerToolDenial(toolName: string): string | null {
  // Built-ins and anything unprefixed: default-deny against the allowlist
  if (!toolName.startsWith('mcp__') && !WORKER_ALLOWED_BUILTINS.has(toolName)) {
    return `Worker sessions can't use ${toolName}: a worker is a leaf helper with a small fixed tool set. It cannot start other agents, message sessions, schedule work or load skills. Do the task yourself and report in the worker-result block.`;
  }
  const bare = /^mcp__session__(.+)$/.exec(toolName)?.[1];
  if (bare === undefined) return null;
  if (WORKER_DENIED_NAMES.has(bare)) {
    return `Worker sessions can't use ${bare}: workers never delegate. Do the task yourself and report in the worker-result block.`;
  }
  if (!WORKER_SESSION_TOOLS.includes(bare)) {
    return `Worker sessions can't use the session tool ${bare}. Workers have a small fixed set of tools (${WORKER_SESSION_TOOLS.join(', ')}). Do the task with those, or say in your worker-result note what you could not do.`;
  }
  return null;
}

/**
 * Whether `filePath` is a worker file (`teams/<team>/workers/**`) or a team's `TEAM.md`
 * (`teams/<team>/TEAM.md`) of this workspace, lexically or as the kernel resolves it (symlinks).
 */
export function isWorkerFileWritePath(filePath: string, workspaceRootPath: string, cwd?: string): boolean {
  if (!filePath.trim()) return false;
  const teamsDir = join(workspaceRootPath, 'teams');
  const raw = isAbsolute(filePath) ? filePath : resolve(cwd ?? workspaceRootPath, filePath);
  const candidates = [resolve(raw)];
  const cache = createPathCache();
  const physical = resolvePhysical(raw, { cache });
  // An opaque path (/proc/self/...) can't be judged: treat as a hit (fail closed)
  if (physical.opaque) return true;
  candidates.push(physical.path);
  const bases = [teamsDir, resolvePhysical(teamsDir, { cache }).path];
  // Compared case-insensitively on every platform: on a case-insensitive file system (macOS, Windows)
  // `Team.MD` and `Workers/` name the same files, and on a case-sensitive one a match only costs a refusal.
  for (const candidate of candidates) {
    for (const base of bases) {
      const rel = relative(base.toLowerCase(), candidate.toLowerCase());
      if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) continue;
      const parts = rel.split(sep);
      // teams/<team>/workers[/...]  or  teams/<team>/TEAM.md
      if (parts.length >= 2 && parts[1] === 'workers') return true;
      if (parts.length === 2 && parts[1] === 'team.md') return true;
    }
  }
  return false;
}

/**
 * What the shell would see after quote removal: `tea''ms/wor""kers` is `teams/workers` to bash.
 * Lower-cased (case-insensitive file systems); quotes and backslash escapes dropped.
 */
function shellFolded(command: string): string {
  return command.replace(/\\\r?\n/g, '').replace(/['"`\\]/g, '').toLowerCase();
}

/**
 * A shell command that names a worker folder, a TEAM.md or a path under `teams/` (loose on purpose: a
 * match only means "ask the user", and only for a command that isn't read-only). Quoting is undone
 * before matching. Out of reach, by design: indirection (a script that builds the path, variables,
 * `$'\x74eams'`, a file the command writes and then runs). Those need the sandbox (Native Codex
 * Ask/Guarded has one) or the user's own review of the script; see the Codex README and the teams docs.
 */
export function commandNamesWorkerFiles(command: string): boolean {
  const folded = shellFolded(command);
  if (/team\.md\b/.test(folded)) return true;
  if (/(^|[^a-z0-9_])teams[/\\]/.test(folded)) return true;
  return /\bteams\b/.test(folded) && /\bworkers\b/.test(folded);
}

/** Patch fields of `update_worker` that change what a worker is told or may do. */
const SUBSTANTIVE_PATCH_FIELDS = ['instructions', 'scope', 'permissionMode', 'sources'] as const;

export function isSubstantiveWorkerUpdate(input: Record<string, unknown>): boolean {
  const patch = input.patch;
  if (!patch || typeof patch !== 'object') return false;
  return SUBSTANTIVE_PATCH_FIELDS.some(field => (patch as Record<string, unknown>)[field] !== undefined);
}

/** The instructions create_worker accepts (WORKER_LIMITS.instructions). The prompt shows all of them: none is cut. */
const PROMPT_INSTRUCTIONS_CHARS = 8000;

function oneLine(value: unknown, max: number): string {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * Multi-line text exactly as given. Never truncated for the user: a prompt that hides part of the
 * standing instructions is worse than none, so text over the limit (which the tool would refuse
 * anyway) is shown whole and flagged.
 */
function block(value: unknown, limit: number): string {
  const text = typeof value === 'string' ? value.replace(/\r/g, '').trim() : '';
  return text.length > limit ? `${text}\n[This text is ${text.length} characters, over the ${limit} the tool accepts: it will be refused.]` : text;
}

function sourcesText(value: unknown): string {
  return Array.isArray(value) ? (value.filter(v => typeof v === 'string').join(', ') || 'none') : 'none';
}

const REASON = 'The instructions become standing orders for every later task of this worker. Check them: a worker acts on a cheaper model that follows injected text less reliably.';

/** The Ask prompt for create_worker: name, scope, mode, sources and the instructions. No "always allow". */
export function describeCreateWorkerForPrompt(input: Record<string, unknown>): { description: string; command: string; reason: string } {
  const lines = [
    `Name: ${oneLine(input.name, 120)}`,
    `Scope: ${oneLine(input.scope, 500)}`,
    `Permission mode (at most): ${oneLine(input.permissionMode, 40) || 'ask (default)'}`,
    `Sources: ${sourcesText(input.sources)}`,
    `Instructions:\n${block(input.instructions, PROMPT_INSTRUCTIONS_CHARS)}`,
  ];
  return { description: `Create worker "${oneLine(input.name, 80)}"`, command: lines.join('\n'), reason: REASON };
}

/** What the user is shown of a worker's current state, for the before side of an update prompt. */
export interface WorkerBefore {
  name: string; scope: string; instructions: string; permissionMode: string; sources: string[]; returns: string;
}

/**
 * The Ask prompt for a substantive update_worker: the worker, the reason and, for each changed field,
 * the current value and the new one in full. `before` is read by the caller from the worker file; when
 * it can't be read the prompt says so instead of showing only the new value as if it were a diff.
 */
export function describeUpdateWorkerForPrompt(input: Record<string, unknown>, before?: WorkerBefore | null): { description: string; command: string; reason: string } {
  const patch = (input.patch && typeof input.patch === 'object' ? input.patch : {}) as Record<string, unknown>;
  const lines = [`Worker: ${oneLine(input.workerId, 80)}`, `Reason: ${oneLine(input.reason, 200)}`];
  if (!before) lines.push('(The current values could not be read; only the new values are shown.)');
  const change = (label: string, was: string | undefined, now: string) => {
    lines.push('', `${label}:`);
    if (before) lines.push(`  before: ${was ?? ''}`);
    lines.push(`  after:  ${now}`);
  };
  const multi = (label: string, was: string | undefined, now: string) => {
    lines.push('', `${label}:`);
    if (before) lines.push('--- before ---', was ?? '');
    lines.push('--- after ---', now);
  };
  if (patch.name !== undefined) change('Name', before?.name, oneLine(patch.name, 120));
  if (patch.scope !== undefined) change('Scope', before?.scope, oneLine(patch.scope, 500));
  if (patch.permissionMode !== undefined) change('Permission mode (at most)', before?.permissionMode, oneLine(patch.permissionMode, 40));
  if (patch.sources !== undefined) change('Sources', before ? before.sources.join(', ') || 'none' : undefined, sourcesText(patch.sources));
  if (patch.returns !== undefined) change('Returns', before?.returns, oneLine(patch.returns, 20));
  if (patch.instructions !== undefined) multi('Instructions', before?.instructions, block(patch.instructions, PROMPT_INSTRUCTIONS_CHARS));
  return { description: `Change worker "${oneLine(input.workerId, 80)}"`, command: lines.join('\n'), reason: REASON };
}
