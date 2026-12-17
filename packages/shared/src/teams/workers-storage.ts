/**
 * Team workers — storage. CONTRACT STUB — implemented by the shared-layer owner.
 *
 *   teams/{team}/workers/{memberId}/{workerId}.md   (frontmatter + instructions body)
 *   teams/{team}/workers/{memberId}/.stats.json     (server-only writer)
 *
 * Every read and write checks each path component from teams/{team}/ down with lstat (no symlinks)
 * and that the file is regular and its realpath stays in the team folder (R9). Creation uses 'wx'.
 */
import type { TeamWorker, TeamWorkersConfig, WorkerChange, WorkerReturnKind, WorkerStats } from './types.ts';
import type { PermissionMode } from '../agent/mode-types.ts';

export const WORKERS_DIR_NAME = 'workers';
export const WORKER_STATS_FILE = '.stats.json';
export const WORKERS_DEFAULTS: TeamWorkersConfig = {
  enabled: false,
  model: { mode: 'auto' },
  maxPermissionMode: 'guarded',
  maxPerMember: 5,
  maxConcurrentPerMember: 3,
  maxConcurrentPerTeam: 8,
};
export const WORKERS_CEILINGS = { maxPerMember: 20, maxConcurrentPerMember: 8, maxConcurrentPerTeam: 16 } as const;
export const WORKER_LIMITS = { name: 80, scope: 500, instructions: 8000, changeNote: 200, maxChanges: 20 } as const;

/** Parse a raw TEAM.md `workers:` value. Never throws; issues describe clamps / fail-closed. */
export function parseWorkersConfig(_raw: unknown): { config: TeamWorkersConfig; issues: string[] } {
  throw new Error('not implemented');
}

/** Frontmatter value written by saveTeam (model auto → 'auto'). */
export function serializeWorkersConfig(_config: TeamWorkersConfig): Record<string, unknown> {
  throw new Error('not implemented');
}

export interface WorkerLoadResult {
  workers: TeamWorker[];
  issues: string[];
}

/** All workers of one member (archived included). Symlinked or invalid files are issues, never read. */
export function listMemberWorkers(_workspaceRoot: string, _teamSlug: string, _memberId: string): WorkerLoadResult {
  throw new Error('not implemented');
}

/** All members' workers keyed by folder name (including folders whose owner no longer exists). */
export function listTeamWorkers(
  _workspaceRoot: string,
  _teamSlug: string,
): { byMember: Record<string, TeamWorker[]>; issues: string[] } {
  throw new Error('not implemented');
}

export function loadWorker(_workspaceRoot: string, _teamSlug: string, _memberId: string, _workerId: string): TeamWorker | null {
  throw new Error('not implemented');
}

export interface CreateWorkerInput {
  name: string;
  scope: string;
  instructions: string;
  permissionMode?: PermissionMode;
  sources?: string[];
  returns?: WorkerReturnKind;
  change: Omit<WorkerChange, 'at'>;
}

/** Exclusive create; id derived from name (toKebabId). Throws TeamStorageError if it exists or input is invalid. */
export function createWorker(_workspaceRoot: string, _teamSlug: string, _memberId: string, _input: CreateWorkerInput): TeamWorker {
  throw new Error('not implemented');
}

export type WorkerPatch = Partial<
  Pick<TeamWorker, 'name' | 'scope' | 'instructions' | 'permissionMode' | 'sources' | 'returns' | 'status'>
>;

/** Refuses (TeamStorageError) when `revision` doesn't match the file on disk. Appends `change` (log capped). */
export function updateWorker(
  _workspaceRoot: string,
  _teamSlug: string,
  _memberId: string,
  _workerId: string,
  _revision: string,
  _patch: WorkerPatch,
  _change: Omit<WorkerChange, 'at'>,
): TeamWorker {
  throw new Error('not implemented');
}

/** Permanent delete (user only). */
export function deleteWorker(_workspaceRoot: string, _teamSlug: string, _memberId: string, _workerId: string): void {
  throw new Error('not implemented');
}

/** Archive every active worker of a member (member removal). Returns archived ids. */
export function archiveMemberWorkers(_workspaceRoot: string, _teamSlug: string, _memberId: string, _note: string): string[] {
  throw new Error('not implemented');
}

export function readWorkerStats(
  _workspaceRoot: string,
  _teamSlug: string,
  _memberId: string,
): { stats: Record<string, WorkerStats>; corrupt: boolean } {
  throw new Error('not implemented');
}

/** Serialised per team in-process; a lost increment is acceptable. */
export function updateWorkerStats(
  _workspaceRoot: string,
  _teamSlug: string,
  _memberId: string,
  _workerId: string,
  _fn: (s: WorkerStats) => WorkerStats,
): void {
  throw new Error('not implemented');
}
