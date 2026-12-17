/**
 * Who is a project's orchestrator, and the limits that apply to it. Pure helpers shared by the
 * server (session options, report delivery, per-turn context) and the tool layer. Roles are derived
 * from project config; nothing is persisted on the session (design §3).
 */

import type { ProjectConfig } from './types.ts';
import { ORCHESTRATOR_DEFAULT_COMPACT_WINDOW, ORCHESTRATOR_DEFAULT_REPORT_MAX_CHARS } from './types.ts';
import { clampOrchestrationValue, ORCHESTRATION_COMPACT_WINDOW_RANGE, ORCHESTRATION_REPORT_MAX_CHARS_RANGE } from './validation.ts';

type OrchestrationProjectLike = Pick<ProjectConfig, 'mode' | 'orchestratorSessionId'> & Partial<Pick<ProjectConfig, 'orchestration'>>;

/** True when `sessionId` is the main chat of an orchestration-mode project. */
export function isOrchestratorSession(
  project: OrchestrationProjectLike | null | undefined,
  sessionId: string | null | undefined,
): boolean {
  return !!project && !!sessionId && project.mode === 'orchestration' && project.orchestratorSessionId === sessionId;
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

/** A stored setting clamped into its range; junk (not a positive number) is the default, not the minimum. */
function boundedSetting(value: unknown, range: { min: number; max: number }, fallback: number): number {
  return positiveInt(value) === undefined ? fallback : clampOrchestrationValue(value, range, fallback);
}

/** The range the Claude CLI accepts for `autoCompactWindow` (same bounds as the global setting). */
export const AUTO_COMPACT_WINDOW_MIN = 100_000;
export const AUTO_COMPACT_WINDOW_MAX = 1_000_000;

/**
 * The auto-compaction window for a session. Orchestrators use the project's `compactWindow`
 * (default 160k, clamped to what the CLI accepts); when a global window is set and smaller, the
 * smaller one wins. Other sessions keep the global value untouched (including `undefined`).
 */
export function resolveAutoCompactWindow(
  project: OrchestrationProjectLike | null | undefined,
  sessionId: string,
  globalWindow: number | undefined,
): number | undefined {
  if (!isOrchestratorSession(project, sessionId)) return globalWindow;
  // config.json can be edited directly, so the stored value is clamped here, not only on update
  const configured = boundedSetting(project?.orchestration?.compactWindow, ORCHESTRATION_COMPACT_WINDOW_RANGE, ORCHESTRATOR_DEFAULT_COMPACT_WINDOW);
  const own = Math.min(AUTO_COMPACT_WINDOW_MAX, Math.max(AUTO_COMPACT_WINDOW_MIN, configured));
  const global = positiveInt(globalWindow);
  return global !== undefined ? Math.min(own, global) : own;
}

/** Max characters of a delegate's report delivered to `parentSessionId`; `fallback` unless it is an orchestrator. */
export function resolveReportMaxChars(
  project: OrchestrationProjectLike | null | undefined,
  parentSessionId: string,
  fallback: number,
): number {
  if (!isOrchestratorSession(project, parentSessionId)) return fallback;
  return boundedSetting(project?.orchestration?.reportMaxChars, ORCHESTRATION_REPORT_MAX_CHARS_RANGE, ORCHESTRATOR_DEFAULT_REPORT_MAX_CHARS);
}

/** Futile compactions (usage still over the window on the next real turn) after which the server stops queueing. */
export const CODEX_COMPACT_MAX_FUTILE = 2;

export interface CodexCompactInput {
  /** The session is an orchestrator on a native Codex backend. */
  eligible: boolean;
  /** Window to stay under (tokens). */
  window: number | undefined;
  /** `tokenUsage.contextUsage` when the backend reports one. */
  contextUsage?: { usedTokens: number | null; isStale?: boolean } | null;
  /** `tokenUsage.inputTokens`: the context size of the last request (what native Codex reports). */
  inputTokens?: number;
  /** A /compact was already queued after this turn, or one is running. */
  alreadyQueued?: boolean;
  /** A compaction finished since the last real turn: this turn's usage says whether it helped. */
  afterCompact?: boolean;
  /** Compactions in a row that did not bring usage under the window. */
  futile?: number;
}

/**
 * Whether the server should queue a `/compact` after a real (non-compaction) turn, and the updated
 * count of futile compactions. Native Codex cannot be given a window, so an orchestrator whose
 * context passed the window is compacted by the server. Uses the fresh `contextUsage` when there is
 * one, else the last request's input tokens. Loop guards: never while one is queued, and after
 * {@link CODEX_COMPACT_MAX_FUTILE} compactions that left the context over the window (a fixed prefix
 * larger than the window) it stops until usage is under the window again.
 */
export function decideCodexCompact(input: CodexCompactInput): { queue: boolean; futile: number } {
  const futile = input.futile ?? 0;
  if (!input.eligible || input.alreadyQueued) return { queue: false, futile };
  const window = positiveInt(input.window);
  if (!window) return { queue: false, futile };
  const usage = input.contextUsage;
  const used = usage && usage.usedTokens !== null && !usage.isStale ? usage.usedTokens : input.inputTokens;
  const over = typeof used === 'number' && Number.isFinite(used) && used > window;
  if (!over) return { queue: false, futile: 0 };
  const nextFutile = input.afterCompact ? futile + 1 : futile;
  return { queue: nextFutile < CODEX_COMPACT_MAX_FUTILE, futile: nextFutile };
}

/** {@link decideCodexCompact}'s verdict alone. */
export function shouldQueueCodexCompact(input: CodexCompactInput): boolean {
  return decideCodexCompact(input).queue;
}
