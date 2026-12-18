import { describe, expect, it } from 'bun:test';
import { MAX_ROLLUP_DEPTH, rollupCost, type CostMeta } from '../cost.ts';

const lead: CostMeta = { id: 'lead', team: { teamSlug: 't', profileId: 'lead' }, tokenUsage: { costUsd: 1, totalTokens: 100 } };
const member = (id: string, parent: string, cost: number): CostMeta => ({
  id, parentSessionId: parent, delegation: { kind: 'member' }, team: { teamSlug: 't', profileId: id }, tokenUsage: { costUsd: cost, totalTokens: 10 },
});
const workerTask = (id: string, parent: string, cost: number, extra: Partial<CostMeta['tokenUsage'] & object> = {}): CostMeta => ({
  id, parentSessionId: parent, delegation: { kind: 'worker', worker: { teamSlug: 't', memberId: 'ann' } }, tokenUsage: { costUsd: cost, totalTokens: 5, ...extra },
});

describe('rollupCost', () => {
  it('sums the root and its delegated descendants, with the workers share', () => {
    const metas = [lead, member('ann', 'lead', 2), workerTask('w1', 'ann', 0.25), workerTask('w2', 'ann', 0.25), member('bob', 'lead', 3)];
    expect(rollupCost(metas, 'lead')).toEqual({ costUsd: 6.5, workersCostUsd: 0.5, tokens: 130, sessions: 5, incomplete: false });
    // a member's total covers its own workers only
    expect(rollupCost(metas, 'ann')).toEqual({ costUsd: 2.5, workersCostUsd: 0.5, tokens: 20, sessions: 3, incomplete: false });
  });

  it('does not double count: each session once, even when listed twice', () => {
    const metas = [lead, member('ann', 'lead', 2), member('ann', 'lead', 2)];
    expect(rollupCost(metas, 'lead').costUsd).toBe(3);
    expect(rollupCost(metas, 'lead').sessions).toBe(2);
  });

  it('ignores sessions without a delegation even if they name the parent, and unrelated sessions', () => {
    const metas: CostMeta[] = [lead, { id: 'branch', parentSessionId: 'lead', tokenUsage: { costUsd: 50 } }, { id: 'other', tokenUsage: { costUsd: 9 } }, member('ann', 'lead', 2)];
    expect(rollupCost(metas, 'lead').costUsd).toBe(3);
  });

  it('is cycle-safe', () => {
    const a: CostMeta = { id: 'a', parentSessionId: 'b', delegation: { kind: 'member' }, tokenUsage: { costUsd: 1 } };
    const b: CostMeta = { id: 'b', parentSessionId: 'a', delegation: { kind: 'member' }, tokenUsage: { costUsd: 2 } };
    expect(rollupCost([a, b], 'a')).toMatchObject({ costUsd: 3, sessions: 2 });
    const self: CostMeta = { id: 's', parentSessionId: 's', delegation: { kind: 'member' }, tokenUsage: { costUsd: 4 } };
    expect(rollupCost([self], 's')).toMatchObject({ costUsd: 4, sessions: 1 });
  });

  it('bounds the depth, and says so with incomplete', () => {
    const chain: CostMeta[] = [{ id: 's0', tokenUsage: { costUsd: 1 } }];
    for (let i = 1; i <= MAX_ROLLUP_DEPTH + 3; i++) chain.push({ id: `s${i}`, parentSessionId: `s${i - 1}`, delegation: { kind: 'member' }, tokenUsage: { costUsd: 1 } });
    const r = rollupCost(chain, 's0');
    expect(r.sessions).toBe(MAX_ROLLUP_DEPTH + 1);
    expect(r.incomplete).toBe(true);
    const short = rollupCost(chain.slice(0, 4), 's0');
    expect(short).toMatchObject({ sessions: 4, incomplete: false });
  });

  it('includes archived and finished sessions (any meta in the list)', () => {
    const archived = { ...member('ann', 'lead', 2), isArchived: true } as CostMeta;
    expect(rollupCost([lead, archived], 'lead').costUsd).toBe(3);
  });

  it('marks incomplete when any session has an unknown price, and keeps the known spend', () => {
    const metas = [lead, member('ann', 'lead', 2), workerTask('w1', 'ann', 0.5, { costUnknown: true })];
    expect(rollupCost(metas, 'lead')).toMatchObject({ costUsd: 3.5, workersCostUsd: 0.5, incomplete: true });
  });

  it('unknown or missing root → zeros; missing or junk usage counts as 0', () => {
    expect(rollupCost([lead], 'nope')).toEqual({ costUsd: 0, workersCostUsd: 0, tokens: 0, sessions: 0, incomplete: false });
    const junk: CostMeta[] = [{ id: 'r' }, { id: 'c', parentSessionId: 'r', delegation: { kind: 'member' }, tokenUsage: { costUsd: Number.NaN, totalTokens: -5 } }];
    expect(rollupCost(junk, 'r')).toMatchObject({ costUsd: 0, tokens: 0, sessions: 2 });
  });
});
