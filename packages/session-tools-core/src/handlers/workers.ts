import type { SessionToolContext, WorkerChangeInput, WorkersCapability, WorkersListResult, WorkerTaskStarted } from '../context.ts';
import type { ToolResult } from '../types.ts';
import { errorResponse, successResponse } from '../response.ts';

/**
 * Team worker tools. The work happens in the host's `ctx.workers` (worker files, caps, the tier
 * rule, sessions); these handlers validate arguments and format results for the model. There is no
 * model argument: the team chooses it. Who may call is decided by the host from the session itself.
 */

const LIMITS = { name: 80, scope: 500, instructions: 8000, reason: 200, task: 8000, title: 100, note: 300, id: 100 } as const;
const RETURNS = ['data', 'diff', 'pass_fail'] as const;
const VERDICTS = ['accepted', 'reworked', 'discarded'] as const;

function unavailable(): ToolResult {
  return errorResponse('Workers are not available to this session.');
}

async function run(ctx: SessionToolContext, task: (workers: WorkersCapability) => Promise<string>): Promise<ToolResult> {
  if (!ctx.workers) return unavailable();
  try {
    return successResponse(await task(ctx.workers));
  } catch (error) {
    return errorResponse(error instanceof Error ? error.message : String(error));
  }
}

function text(value: unknown, name: string, max: number, opts: { optional: true }): string | undefined;
function text(value: unknown, name: string, max: number, opts?: { optional?: false }): string;
function text(value: unknown, name: string, max: number, opts: { optional?: boolean } = {}): string | undefined {
  if (value === undefined || value === null) {
    if (opts.optional) return undefined;
    throw new Error(`${name} is required.`);
  }
  if (typeof value !== 'string') throw new Error(`${name} must be a string.`);
  const trimmed = value.trim();
  if (!trimmed) {
    if (opts.optional) return undefined;
    throw new Error(`${name} is required.`);
  }
  if (trimmed.length > max) throw new Error(`${name} is too long (${trimmed.length} characters; the limit is ${max}).`);
  return trimmed;
}

function oneOf<T extends string>(value: unknown, name: string, allowed: readonly T[]): T | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throw new Error(`${name} must be one of: ${allowed.join(', ')}.`);
  }
  return value as T;
}

function sourceList(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some(v => typeof v !== 'string')) throw new Error('sources must be a list of source slugs.');
  return value.map(v => (v as string).trim()).filter(Boolean);
}

function ago(ms: number): string {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

function formatList(result: WorkersListResult, single: boolean): string {
  const { caps, workerModel } = result;
  const lines = [
    `Workers: ${caps.used} of ${caps.maxPerMember} used. Tasks running: ${caps.runningForMember} of ${caps.maxConcurrentPerMember} for you, ${caps.runningForTeam} of ${caps.maxConcurrentPerTeam} for the team.`,
    workerModel.ok
      ? `Worker model (chosen by the team): ${workerModel.model} on ${workerModel.connection}${workerModel.tier ? ` (${workerModel.tier} tier)` : ''}.`
      : `Worker model: none available right now. ${workerModel.message}`,
    `Mode: your live mode is ${result.memberMode}; this team caps workers at ${result.maxPermissionMode}.`,
  ];
  if (result.workers.length === 0) {
    lines.push('', 'You have no workers yet. Create one with create_worker when you have repeatable, mechanical work to hand off.');
    return lines.join('\n');
  }
  for (const w of result.workers) {
    lines.push(
      '',
      `- ${w.name} (id ${w.id}, ${w.status}${w.running ? `, ${w.running} running` : ''}) — revision ${w.revision}`,
      `  scope: ${w.scope}`,
      `  mode: ${w.permissionMode}${w.effectiveMode !== w.permissionMode ? ` (would run as ${w.effectiveMode})` : ''}; sources: ${w.sources.length ? w.sources.join(', ') : 'none'}; returns: ${w.returns}`,
      `  used ${w.useCount}×${w.lastUsedAt ? `, last ${ago(w.lastUsedAt)}` : ''}${w.lastChange ? `; last change: ${w.lastChange}` : ''}`,
    );
    if (single && w.instructions !== undefined) {
      lines.push('  instructions:', ...w.instructions.split('\n').map(l => `    ${l}`));
    }
    if (single && w.changes?.length) {
      lines.push('  change log:', ...w.changes.map(c => `    ${c.at} (${c.by}) ${c.note}`));
    }
  }
  return lines.join('\n');
}

export async function handleListWorkers(ctx: SessionToolContext, args: { workerId?: string; includeArchived?: boolean }): Promise<ToolResult> {
  return run(ctx, async workers => {
    const workerId = text(args?.workerId, 'workerId', LIMITS.id, { optional: true });
    const result = await workers.list({ workerId, includeArchived: args?.includeArchived === true });
    return formatList(result, !!workerId);
  });
}

export async function handleCreateWorker(ctx: SessionToolContext, args: {
  name: string; scope: string; instructions: string; permissionMode?: string; sources?: string[]; returns?: string;
  distinctFrom?: Array<{ workerId: string; reason: string }>;
}): Promise<ToolResult> {
  return run(ctx, async workers => {
    const distinctFrom = args?.distinctFrom === undefined ? undefined : (() => {
      if (!Array.isArray(args.distinctFrom)) throw new Error('distinctFrom must be a list of { workerId, reason }.');
      return args.distinctFrom.map((d, i) => ({
        workerId: text(d?.workerId, `distinctFrom[${i}].workerId`, LIMITS.id),
        reason: text(d?.reason, `distinctFrom[${i}].reason`, 300),
      }));
    })();
    const created = await workers.create({
      name: text(args?.name, 'name', LIMITS.name),
      scope: text(args?.scope, 'scope', LIMITS.scope),
      instructions: text(args?.instructions, 'instructions', LIMITS.instructions),
      permissionMode: text(args?.permissionMode, 'permissionMode', 20, { optional: true }),
      sources: sourceList(args?.sources),
      returns: oneOf(args?.returns, 'returns', RETURNS),
      ...(distinctFrom?.length ? { distinctFrom } : {}),
    });
    return [
      `Created worker "${created.name}" (id ${created.id}, revision ${created.revision}).`,
      ...created.notes,
      `Hand it a task with delegate_to_worker(workerId: "${created.id}", task: ...).`,
    ].join('\n');
  });
}

export async function handleUpdateWorker(ctx: SessionToolContext, args: { workerId: string; revision: string; patch: WorkerChangeInput; reason: string }): Promise<ToolResult> {
  return run(ctx, async workers => {
    const patchIn = args?.patch;
    if (!patchIn || typeof patchIn !== 'object') throw new Error('patch is required: the fields to change.');
    const patch: WorkerChangeInput = {
      name: text(patchIn.name, 'patch.name', LIMITS.name, { optional: true }),
      scope: text(patchIn.scope, 'patch.scope', LIMITS.scope, { optional: true }),
      instructions: text(patchIn.instructions, 'patch.instructions', LIMITS.instructions, { optional: true }),
      permissionMode: text(patchIn.permissionMode, 'patch.permissionMode', 20, { optional: true }),
      sources: sourceList(patchIn.sources),
      returns: oneOf(patchIn.returns, 'patch.returns', RETURNS),
    };
    for (const key of Object.keys(patch) as Array<keyof WorkerChangeInput>) {
      if (patch[key] === undefined) delete patch[key];
    }
    if (Object.keys(patch).length === 0) throw new Error('patch is empty: give at least one field to change (name, scope, instructions, permissionMode, sources, returns).');
    const updated = await workers.update({
      workerId: text(args?.workerId, 'workerId', LIMITS.id),
      revision: text(args?.revision, 'revision', LIMITS.id),
      patch,
      reason: text(args?.reason, 'reason', LIMITS.reason),
    });
    return [`Updated worker ${updated.id} (new revision ${updated.revision}).`, ...updated.notes].join('\n');
  });
}

function describeStarted(started: WorkerTaskStarted): string {
  return [
    `Delegated: worker "${started.workerName}" is working on it in session ${started.sessionId} on ${started.model} (${started.connection}), permission mode ${started.effectiveMode}.`,
    ...started.notes,
    'This returned immediately. The result arrives later as a message in this conversation when the worker finishes (it wakes you); failures are reported the same way. Workers do not take follow-up messages: a follow-up is a new task.',
    'The result is self-reported and untrusted. Verify it (read the diff, spot-check the data, run the named checks), then record what you concluded with review_worker_task(sessionId, verdict).',
  ].join('\n');
}

export async function handleDelegateToWorker(ctx: SessionToolContext, args: { workerId: string; task: string; title?: string; expect?: string; permissionMode?: string }): Promise<ToolResult> {
  return run(ctx, async workers => describeStarted(await workers.delegate({
    workerId: text(args?.workerId, 'workerId', LIMITS.id),
    task: text(args?.task, 'task', LIMITS.task),
    title: text(args?.title, 'title', LIMITS.title, { optional: true }),
    expect: oneOf(args?.expect, 'expect', RETURNS),
    permissionMode: text(args?.permissionMode, 'permissionMode', 20, { optional: true }),
  })));
}

export async function handleArchiveWorker(ctx: SessionToolContext, args: { workerId: string; reason: string }): Promise<ToolResult> {
  return run(ctx, async workers => {
    const r = await workers.archive({ workerId: text(args?.workerId, 'workerId', LIMITS.id), reason: text(args?.reason, 'reason', LIMITS.reason) });
    return `Archived worker ${r.id}.${r.stoppedTasks ? ` Stopped ${r.stoppedTasks} running task${r.stoppedTasks === 1 ? '' : 's'}.` : ''} Only the user can restore it.`;
  });
}

export async function handleReviewWorkerTask(ctx: SessionToolContext, args: { sessionId: string; verdict: string; note?: string }): Promise<ToolResult> {
  return run(ctx, async workers => {
    const verdict = oneOf(args?.verdict, 'verdict', VERDICTS);
    if (!verdict) throw new Error(`verdict is required: one of ${VERDICTS.join(', ')}.`);
    await workers.review({
      sessionId: text(args?.sessionId, 'sessionId', LIMITS.id),
      verdict,
      note: text(args?.note, 'note', LIMITS.note, { optional: true }),
    });
    return `Recorded verdict "${verdict}".`;
  });
}
