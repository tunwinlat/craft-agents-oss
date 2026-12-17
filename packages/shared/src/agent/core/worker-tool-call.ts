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

/** Built-in tools that start another agent or load skills; a worker is a leaf with no skills. */
const WORKER_DENIED_BUILTINS = new Set(['Task', 'Agent', 'Skill']);

/**
 * Why a worker session may not call `toolName`, or null when it may (it may still be refused by the
 * mode and source rules). `mcp__session__*` is default-deny outside WORKER_SESSION_TOOLS.
 */
export function workerToolDenial(toolName: string): string | null {
  if (WORKER_DENIED_BUILTINS.has(toolName)) {
    return `Worker sessions can't use ${toolName}: a worker is a leaf helper and cannot start other agents or load skills. Do the task yourself and report in the worker-result block.`;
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
  for (const candidate of candidates) {
    for (const base of bases) {
      const rel = relative(base, candidate);
      if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) continue;
      const parts = rel.split(sep);
      // teams/<team>/workers[/...]  or  teams/<team>/TEAM.md
      if (parts.length >= 2 && parts[1] === 'workers') return true;
      if (parts.length === 2 && parts[1] === 'TEAM.md') return true;
    }
  }
  return false;
}

/** A shell command that names a worker folder or a TEAM.md (loose on purpose: a match only means "ask the user"). */
export function commandNamesWorkerFiles(command: string): boolean {
  if (/\bTEAM\.md\b/.test(command)) return true;
  return /\bteams\b/.test(command) && /\bworkers\b/.test(command);
}

/** Patch fields of `update_worker` that change what a worker is told or may do. */
const SUBSTANTIVE_PATCH_FIELDS = ['instructions', 'scope', 'permissionMode', 'sources'] as const;

export function isSubstantiveWorkerUpdate(input: Record<string, unknown>): boolean {
  const patch = input.patch;
  if (!patch || typeof patch !== 'object') return false;
  return SUBSTANTIVE_PATCH_FIELDS.some(field => (patch as Record<string, unknown>)[field] !== undefined);
}

const PROMPT_TEXT_CHARS = 4000;

function oneLine(value: unknown, max: number): string {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function block(value: unknown, max: number): string {
  const text = typeof value === 'string' ? value.replace(/\r/g, '').trim() : '';
  return text.length > max ? `${text.slice(0, max)}\n… (${text.length - max} more characters)` : text;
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
    `Instructions:\n${block(input.instructions, PROMPT_TEXT_CHARS)}`,
  ];
  return { description: `Create worker "${oneLine(input.name, 80)}"`, command: lines.join('\n'), reason: REASON };
}

/** The Ask prompt for a substantive update_worker: the worker, the reason and each field it changes. */
export function describeUpdateWorkerForPrompt(input: Record<string, unknown>): { description: string; command: string; reason: string } {
  const patch = (input.patch && typeof input.patch === 'object' ? input.patch : {}) as Record<string, unknown>;
  const lines = [`Worker: ${oneLine(input.workerId, 80)}`, `Reason: ${oneLine(input.reason, 200)}`, 'Changes (the new values; list_workers shows the current ones):'];
  if (patch.name !== undefined) lines.push(`Name → ${oneLine(patch.name, 120)}`);
  if (patch.scope !== undefined) lines.push(`Scope → ${oneLine(patch.scope, 500)}`);
  if (patch.permissionMode !== undefined) lines.push(`Permission mode (at most) → ${oneLine(patch.permissionMode, 40)}`);
  if (patch.sources !== undefined) lines.push(`Sources → ${sourcesText(patch.sources)}`);
  if (patch.returns !== undefined) lines.push(`Returns → ${oneLine(patch.returns, 20)}`);
  if (patch.instructions !== undefined) lines.push(`Instructions → \n${block(patch.instructions, PROMPT_TEXT_CHARS)}`);
  return { description: `Change worker "${oneLine(input.workerId, 80)}"`, command: lines.join('\n'), reason: REASON };
}
