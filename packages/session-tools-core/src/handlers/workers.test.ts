import { describe, it, expect } from 'bun:test';
import {
  handleArchiveWorker, handleCreateWorker, handleDelegateToWorker, handleListWorkers,
  handleReviewWorkerTask, handleUpdateWorker,
} from './workers.ts';
import { CreateWorkerSchema, DelegateToWorkerSchema, UpdateWorkerSchema, ListWorkersSchema, ArchiveWorkerSchema, ReviewWorkerTaskSchema, SESSION_TOOL_DEFS } from '../tool-defs.ts';
import type { SessionToolContext, WorkersCapability, WorkersListResult } from '../context.ts';

const LIST: WorkersListResult = {
  caps: { maxPerMember: 5, used: 1, maxConcurrentPerMember: 3, runningForMember: 1, maxConcurrentPerTeam: 8, runningForTeam: 2 },
  maxPermissionMode: 'guarded',
  memberMode: 'allow-all',
  workerModel: { ok: true, connection: 'conn-a', model: 'small-1', tier: 'fast' },
  workers: [{
    id: 'formatter', name: 'Formatter', scope: 'Reformat lists', status: 'active', permissionMode: 'allow-all', effectiveMode: 'guarded',
    sources: ['github'], returns: 'diff', revision: 'abc123', useCount: 4, lastUsedAt: Date.now() - 5000, running: 1,
    lastChange: 'created', instructions: 'Line one\nLine two', changes: [{ at: '2026-01-01T00:00:00Z', by: 'owner', note: 'created' }],
  }],
};

function make(overrides: Partial<WorkersCapability> = {}) {
  const calls: Array<{ fn: string; req: unknown }> = [];
  const record = (fn: string, result: unknown) => async (req: unknown) => { calls.push({ fn, req }); return result as never; };
  const workers: WorkersCapability = {
    list: record('list', LIST),
    create: record('create', { id: 'formatter', revision: 'r1', name: 'Formatter', notes: ['Mode lowered.'] }),
    update: record('update', { id: 'formatter', revision: 'r2', notes: [] }),
    delegate: record('delegate', { sessionId: 's-1', workerId: 'formatter', workerName: 'Formatter', connection: 'conn-a', model: 'small-1', effectiveMode: 'guarded', notes: ['Sources narrowed to: github.'] }),
    archive: record('archive', { id: 'formatter', stoppedTasks: 2 }),
    review: record('review', { recorded: true }),
    ...overrides,
  };
  return { ctx: { workers } as unknown as SessionToolContext, calls };
}
const noWorkers = { } as unknown as SessionToolContext;
const body = (r: { content: Array<{ text: string }> }) => r.content.map(c => c.text).join('\n');

describe('worker tool handlers: availability', () => {
  it('every handler says workers are unavailable without the capability', async () => {
    const results = await Promise.all([
      handleListWorkers(noWorkers, {}),
      handleCreateWorker(noWorkers, { name: 'a', scope: 'b', instructions: 'c' }),
      handleUpdateWorker(noWorkers, { workerId: 'a', revision: 'r', patch: { scope: 'x' }, reason: 'y' }),
      handleDelegateToWorker(noWorkers, { workerId: 'a', task: 't' }),
      handleArchiveWorker(noWorkers, { workerId: 'a', reason: 'r' }),
      handleReviewWorkerTask(noWorkers, { sessionId: 's', verdict: 'accepted' }),
    ]);
    for (const r of results) {
      expect(r.isError).toBe(true);
      expect(body(r)).toContain('Workers are not available to this session.');
    }
  });

  it('passes the refusal of the host through as an error result', async () => {
    const { ctx } = make({ create: async () => { throw new Error('Refused: you already have 5 of 5 workers.'); } });
    const r = await handleCreateWorker(ctx, { name: 'a', scope: 'b', instructions: 'c' });
    expect(r.isError).toBe(true);
    expect(body(r)).toContain('5 of 5');
  });
});

describe('worker tool handlers: validation', () => {
  it('bounds name, scope, instructions, reason, task', async () => {
    const { ctx, calls } = make();
    expect(body(await handleCreateWorker(ctx, { name: 'x'.repeat(81), scope: 's', instructions: 'i' }))).toContain('name is too long');
    expect(body(await handleCreateWorker(ctx, { name: 'n', scope: 's'.repeat(501), instructions: 'i' }))).toContain('scope is too long');
    expect(body(await handleCreateWorker(ctx, { name: 'n', scope: 's', instructions: 'i'.repeat(8001) }))).toContain('instructions is too long');
    expect(body(await handleUpdateWorker(ctx, { workerId: 'w', revision: 'r', patch: { scope: 's' }, reason: 'r'.repeat(201) }))).toContain('reason is too long');
    expect(body(await handleDelegateToWorker(ctx, { workerId: 'w', task: 't'.repeat(8001) }))).toContain('task is too long');
    expect(calls).toHaveLength(0);
  });

  it('requires the mandatory fields', async () => {
    const { ctx, calls } = make();
    expect(body(await handleCreateWorker(ctx, { name: ' ', scope: 's', instructions: 'i' }))).toContain('name is required');
    expect(body(await handleDelegateToWorker(ctx, { workerId: 'w', task: '' }))).toContain('task is required');
    expect(body(await handleArchiveWorker(ctx, { workerId: 'w', reason: '' }))).toContain('reason is required');
    expect(body(await handleUpdateWorker(ctx, { workerId: 'w', revision: 'r', patch: {}, reason: 'why' }))).toContain('patch is empty');
    expect(body(await handleUpdateWorker(ctx, { workerId: 'w', revision: '', patch: { scope: 'x' }, reason: 'why' }))).toContain('revision is required');
    expect(calls).toHaveLength(0);
  });

  it('rejects an unknown return kind and verdict', async () => {
    const { ctx, calls } = make();
    expect(body(await handleCreateWorker(ctx, { name: 'n', scope: 's', instructions: 'i', returns: 'json' as never }))).toContain('returns must be one of');
    expect(body(await handleDelegateToWorker(ctx, { workerId: 'w', task: 't', expect: 'prose' as never }))).toContain('expect must be one of');
    expect(body(await handleReviewWorkerTask(ctx, { sessionId: 's', verdict: 'great' as never }))).toContain('verdict must be one of');
    expect(body(await handleReviewWorkerTask(ctx, { sessionId: 's', verdict: undefined as never }))).toContain('verdict is required');
    expect(calls).toHaveLength(0);
  });

  it('never forwards a model argument', async () => {
    const { ctx, calls } = make();
    await handleCreateWorker(ctx, { name: 'n', scope: 's', instructions: 'i', model: 'big', connection: 'c' } as never);
    await handleUpdateWorker(ctx, { workerId: 'w', revision: 'r', patch: { scope: 'x', model: 'big' } as never, reason: 'why' });
    await handleDelegateToWorker(ctx, { workerId: 'w', task: 't', model: 'big' } as never);
    for (const call of calls) expect(JSON.stringify(call.req)).not.toContain('big');
  });

  it('forwards trimmed, validated arguments', async () => {
    const { ctx, calls } = make();
    await handleCreateWorker(ctx, {
      name: '  Fmt ', scope: ' s ', instructions: ' i ', sources: [' github '], returns: 'diff',
      distinctFrom: [{ workerId: 'other', reason: 'different' }],
    });
    expect(calls[0]!.req).toMatchObject({ name: 'Fmt', scope: 's', instructions: 'i', sources: ['github'], returns: 'diff', distinctFrom: [{ workerId: 'other', reason: 'different' }] });
    const bad = await handleCreateWorker(ctx, { name: 'n', scope: 's', instructions: 'i', sources: [1] as never });
    expect(body(bad)).toContain('sources must be a list');
    const badDistinct = await handleCreateWorker(ctx, { name: 'n', scope: 's', instructions: 'i', distinctFrom: [{ workerId: 'o', reason: '' }] });
    expect(body(badDistinct)).toContain('distinctFrom[0].reason is required');
  });
});

describe('worker tool handlers: formatting', () => {
  it('list_workers shows caps, the model chosen by the team, and each worker', async () => {
    const { ctx } = make();
    const text = body(await handleListWorkers(ctx, {}));
    expect(text).toContain('1 of 5 used');
    expect(text).toContain('small-1 on conn-a (fast tier)');
    expect(text).toContain('chosen by the team');
    expect(text).toContain('revision abc123');
    expect(text).toContain('would run as guarded');
    expect(text).not.toContain('Line one');
  });

  it('list_workers with workerId shows instructions and the change log', async () => {
    const { ctx, calls } = make();
    const text = body(await handleListWorkers(ctx, { workerId: 'formatter' }));
    expect(calls[0]!.req).toEqual({ workerId: 'formatter', includeArchived: false });
    expect(text).toContain('Line two');
    expect(text).toContain('change log');
  });

  it('list_workers explains when no model can be used', async () => {
    const { ctx } = make({ list: async () => ({ ...LIST, workers: [], workerModel: { ok: false, message: 'Your model is already the cheapest tier.' } }) });
    const text = body(await handleListWorkers(ctx, {}));
    expect(text).toContain('none available');
    expect(text).toContain('cheapest tier');
    expect(text).toContain('no workers yet');
  });

  it('delegate_to_worker returns immediately and tells the member to verify and review', async () => {
    const { ctx } = make();
    const text = body(await handleDelegateToWorker(ctx, { workerId: 'formatter', task: 'do it' }));
    expect(text).toContain('session s-1');
    expect(text).toContain('small-1');
    expect(text).toContain('Sources narrowed');
    expect(text).toContain('returned immediately');
    expect(text).toContain('review_worker_task');
    expect(text).toContain('untrusted');
  });

  it('create, update, archive and review confirm what happened', async () => {
    const { ctx } = make();
    expect(body(await handleCreateWorker(ctx, { name: 'Formatter', scope: 's', instructions: 'i' }))).toContain('Created worker "Formatter" (id formatter, revision r1)');
    expect(body(await handleUpdateWorker(ctx, { workerId: 'formatter', revision: 'r1', patch: { scope: 'x' }, reason: 'widen' }))).toContain('new revision r2');
    expect(body(await handleArchiveWorker(ctx, { workerId: 'formatter', reason: 'unused' }))).toContain('Stopped 2 running tasks');
    expect(body(await handleReviewWorkerTask(ctx, { sessionId: 's-1', verdict: 'reworked' }))).toContain('reworked');
  });
});

describe('worker tool registry entries', () => {
  const names = ['list_workers', 'create_worker', 'update_worker', 'delegate_to_worker', 'archive_worker', 'review_worker_task'];

  it('registers all six, mutating ones blocked in Explore, list_workers read-only', () => {
    const defs = SESSION_TOOL_DEFS.filter(d => names.includes(d.name));
    expect(defs.map(d => d.name).sort()).toEqual([...names].sort());
    for (const d of defs) {
      expect(d.executionMode).toBe('registry');
      if (d.name === 'list_workers') { expect(d.safeMode).toBe('allow'); expect(d.readOnly).toBe(true); }
      else expect(d.safeMode).toBe('block');
    }
  });

  it('has no model-like argument on any worker schema', () => {
    for (const schema of [ListWorkersSchema, CreateWorkerSchema, UpdateWorkerSchema, DelegateToWorkerSchema, ArchiveWorkerSchema, ReviewWorkerTaskSchema]) {
      const keys = Object.keys(schema.shape);
      expect(keys.filter(k => /model|connection/i.test(k))).toEqual([]);
    }
    expect(Object.keys(UpdateWorkerSchema.shape.patch.shape).filter(k => /model|connection/i.test(k))).toEqual([]);
  });

  it('enforces the bounds in the schemas', () => {
    expect(CreateWorkerSchema.safeParse({ name: 'n', scope: 's'.repeat(501), instructions: 'i' }).success).toBe(false);
    expect(CreateWorkerSchema.safeParse({ name: 'n', scope: 's', instructions: 'i'.repeat(8001) }).success).toBe(false);
    expect(CreateWorkerSchema.safeParse({ name: 'n', scope: 's', instructions: 'i' }).success).toBe(true);
    expect(DelegateToWorkerSchema.safeParse({ workerId: 'w', task: 't', expect: 'nope' }).success).toBe(false);
    expect(UpdateWorkerSchema.safeParse({ workerId: 'w', revision: 'r', patch: {}, reason: 'r'.repeat(201) }).success).toBe(false);
    expect(ReviewWorkerTaskSchema.safeParse({ sessionId: 's', verdict: 'accepted' }).success).toBe(true);
  });
});
