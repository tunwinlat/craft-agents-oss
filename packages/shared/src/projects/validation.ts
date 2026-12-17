/**
 * Validation of project config patches coming from clients (`projects:update`).
 *
 * Pure, so the rules are testable without an RPC server. A strict allowlist: the server owns
 * `mode` (via `projects:setMode`) and `orchestratorSessionId`.
 */

import type { ProjectConfig, ProjectMode, ProjectOrchestrationSettings } from './types.ts';

export const PROJECT_MODES: readonly ProjectMode[] = ['standard', 'orchestration'];

/** Bounds for `orchestration` settings (tokens / characters). */
export const ORCHESTRATION_COMPACT_WINDOW_RANGE = { min: 32_000, max: 2_000_000 } as const;
export const ORCHESTRATION_REPORT_MAX_CHARS_RANGE = { min: 200, max: 12_000 } as const;

export function isProjectMode(value: unknown): value is ProjectMode {
  return typeof value === 'string' && (PROJECT_MODES as readonly string[]).includes(value);
}

export class ProjectPatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProjectPatchError';
  }
}

function integerInRange(field: string, value: unknown, range: { min: number; max: number }): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < range.min || value > range.max) {
    throw new ProjectPatchError(`orchestration.${field} must be an integer between ${range.min} and ${range.max}.`);
  }
  return value;
}

/** Validate an `orchestration` value. `null`/`undefined` clear it (back to defaults). */
export function validateOrchestrationSettings(value: unknown): ProjectOrchestrationSettings | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new ProjectPatchError('orchestration must be an object.');
  }
  const input = value as Record<string, unknown>;
  const unknownKeys = Object.keys(input).filter(k => k !== 'compactWindow' && k !== 'reportMaxChars');
  if (unknownKeys.length) {
    throw new ProjectPatchError(`Unknown orchestration setting(s): ${unknownKeys.join(', ')}.`);
  }
  const out: ProjectOrchestrationSettings = {};
  if (input.compactWindow !== undefined) out.compactWindow = integerInRange('compactWindow', input.compactWindow, ORCHESTRATION_COMPACT_WINDOW_RANGE);
  if (input.reportMaxChars !== undefined) out.reportMaxChars = integerInRange('reportMaxChars', input.reportMaxChars, ORCHESTRATION_REPORT_MAX_CHARS_RANGE);
  return out;
}

export type ProjectPatch = Partial<Omit<ProjectConfig, 'id' | 'slug' | 'createdAt'>>;

const TEXT_LIMITS = { name: 200, description: 2_000, details: 50_000, workingDirectory: 4_096, colorTheme: 100, color: 64 } as const;
const MAX_KANBAN_COLUMNS = 50;

/** Fields a client may change through `projects:update`. Everything else is rejected. */
const PATCHABLE = new Set<string>([...Object.keys(TEXT_LIMITS), 'archivedAt', 'kanbanColumns', 'orchestration']);

function textField(key: keyof typeof TEXT_LIMITS, value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined; // clears the field
  if (typeof value !== 'string' || value.includes('\0')) throw new ProjectPatchError(`${key} must be a string.`);
  if (value.length > TEXT_LIMITS[key]) throw new ProjectPatchError(`${key} is too long (max ${TEXT_LIMITS[key]} characters).`);
  if (key === 'name' && value.trim() === '') throw new ProjectPatchError('name cannot be empty.');
  return value;
}

function kanbanColumns(value: unknown): ProjectConfig['kanbanColumns'] {
  if (value === null || value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > MAX_KANBAN_COLUMNS) throw new ProjectPatchError(`kanbanColumns must be a list of at most ${MAX_KANBAN_COLUMNS} columns.`);
  for (const column of value) {
    if (!column || typeof column !== 'object' || typeof column.id !== 'string' || typeof column.name !== 'string') {
      throw new ProjectPatchError('Every kanban column needs a string id and name.');
    }
  }
  return value as ProjectConfig['kanbanColumns'];
}

/**
 * Returns the patch that is safe to apply, or throws `ProjectPatchError`. Allowlist, not blocklist:
 * - `mode` changes only through `projects:setMode` (entering orchestration also creates the
 *   orchestrator and runs the archived/private checks); `orchestratorSessionId` is server-only.
 *   A client may send neither, not even the current value.
 * - `id`, `slug`, `createdAt`, `updatedAt` and any unknown key are rejected.
 * - `orchestration` numbers are range-checked (and clamped again where they are used, because
 *   `config.json` can be edited directly).
 * `null` clears an optional field, like `undefined`.
 */
export function validateProjectPatch(patch: unknown, _existing?: ProjectConfig): ProjectPatch {
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new ProjectPatchError('Project patch must be an object.');
  }
  const input = patch as Record<string, unknown>;
  if ('mode' in input) {
    if (!isProjectMode(input.mode)) {
      throw new ProjectPatchError(`Unknown project mode: ${JSON.stringify(input.mode)}. Use ${PROJECT_MODES.join(' or ')}.`);
    }
    throw new ProjectPatchError('Change the mode with projects:setMode, not projects:update (entering orchestration also creates the orchestrator session).');
  }
  if ('orchestratorSessionId' in input) {
    throw new ProjectPatchError('orchestratorSessionId is set by the server and cannot be set by a client. Use projects:setMode to start an orchestrator.');
  }
  const unknown = Object.keys(input).filter(k => !PATCHABLE.has(k));
  if (unknown.length) throw new ProjectPatchError(`Cannot update ${unknown.join(', ')} on a project.`);

  const out: Record<string, unknown> = {};
  for (const key of Object.keys(input)) {
    const value = input[key];
    if (key in TEXT_LIMITS) out[key] = textField(key as keyof typeof TEXT_LIMITS, value);
    else if (key === 'archivedAt') {
      if (value !== null && value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value < 0)) throw new ProjectPatchError('archivedAt must be a timestamp.');
      out.archivedAt = value ?? undefined;
    } else if (key === 'kanbanColumns') out.kanbanColumns = kanbanColumns(value);
    else if (key === 'orchestration') out.orchestration = validateOrchestrationSettings(value);
  }
  return out as ProjectPatch;
}

/** Clamp a stored or requested value into its allowed range (for consumers of hand-edited configs). */
export function clampOrchestrationValue(value: unknown, range: { min: number; max: number }, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(range.max, Math.max(range.min, Math.floor(value)));
}
