import { describe, it, expect } from 'bun:test';
import {
  AUTO_COMPACT_WINDOW_MAX,
  AUTO_COMPACT_WINDOW_MIN,
  CODEX_COMPACT_MAX_FUTILE,
  decideCodexCompact,
  isOrchestratorSession,
  resolveAutoCompactWindow,
  resolveReportMaxChars,
  shouldQueueCodexCompact,
} from '../orchestration-role.ts';
import { ORCHESTRATOR_DEFAULT_COMPACT_WINDOW, ORCHESTRATOR_DEFAULT_REPORT_MAX_CHARS } from '../types.ts';

const orch = { mode: 'orchestration' as const, orchestratorSessionId: 'o1' };

describe('isOrchestratorSession', () => {
  it('is true only for the orchestrator of an orchestration project', () => {
    expect(isOrchestratorSession(orch, 'o1')).toBe(true);
    expect(isOrchestratorSession(orch, 'other')).toBe(false);
    expect(isOrchestratorSession({ mode: 'standard', orchestratorSessionId: 'o1' }, 'o1')).toBe(false);
    expect(isOrchestratorSession({ orchestratorSessionId: 'o1' }, 'o1')).toBe(false);
    expect(isOrchestratorSession({ mode: 'orchestration' }, 'o1')).toBe(false);
    expect(isOrchestratorSession(null, 'o1')).toBe(false);
    expect(isOrchestratorSession(orch, undefined)).toBe(false);
  });
});

describe('resolveAutoCompactWindow', () => {
  it('leaves non-orchestrators on the global value', () => {
    expect(resolveAutoCompactWindow(orch, 'other', 500_000)).toBe(500_000);
    expect(resolveAutoCompactWindow(orch, 'other', undefined)).toBeUndefined();
    expect(resolveAutoCompactWindow(null, 'o1', undefined)).toBeUndefined();
  });
  it('uses the default window for an orchestrator with no global value', () => {
    expect(resolveAutoCompactWindow(orch, 'o1', undefined)).toBe(ORCHESTRATOR_DEFAULT_COMPACT_WINDOW);
  });
  it('uses the project window when set', () => {
    expect(resolveAutoCompactWindow({ ...orch, orchestration: { compactWindow: 120_000 } }, 'o1', undefined)).toBe(120_000);
  });
  it('keeps the smaller of project and global', () => {
    expect(resolveAutoCompactWindow(orch, 'o1', 100_000)).toBe(100_000);
    expect(resolveAutoCompactWindow(orch, 'o1', 900_000)).toBe(ORCHESTRATOR_DEFAULT_COMPACT_WINDOW);
    expect(resolveAutoCompactWindow({ ...orch, orchestration: { compactWindow: 300_000 } }, 'o1', 200_000)).toBe(200_000);
  });
  it('clamps a project window to what the CLI accepts, and ignores junk', () => {
    expect(resolveAutoCompactWindow({ ...orch, orchestration: { compactWindow: 5_000 } }, 'o1', undefined)).toBe(AUTO_COMPACT_WINDOW_MIN);
    expect(resolveAutoCompactWindow({ ...orch, orchestration: { compactWindow: 9e9 } }, 'o1', undefined)).toBe(AUTO_COMPACT_WINDOW_MAX);
    expect(resolveAutoCompactWindow({ ...orch, orchestration: { compactWindow: -1 } }, 'o1', undefined)).toBe(ORCHESTRATOR_DEFAULT_COMPACT_WINDOW);
    expect(resolveAutoCompactWindow({ ...orch, orchestration: { compactWindow: NaN } }, 'o1', undefined)).toBe(ORCHESTRATOR_DEFAULT_COMPACT_WINDOW);
    expect(resolveAutoCompactWindow({ ...orch, orchestration: { compactWindow: '160000' as never } }, 'o1', undefined)).toBe(ORCHESTRATOR_DEFAULT_COMPACT_WINDOW);
    expect(resolveAutoCompactWindow({ ...orch, orchestration: { compactWindow: 32_000 } }, 'o1', undefined)).toBe(AUTO_COMPACT_WINDOW_MIN);
  });
});

describe('resolveReportMaxChars', () => {
  it('uses the fallback unless the parent is the orchestrator', () => {
    expect(resolveReportMaxChars(orch, 'other', 12_000)).toBe(12_000);
    expect(resolveReportMaxChars({ mode: 'standard', orchestratorSessionId: 'o1' }, 'o1', 12_000)).toBe(12_000);
    expect(resolveReportMaxChars(null, 'o1', 12_000)).toBe(12_000);
  });
  it('uses the default, or the project value, for the orchestrator', () => {
    expect(resolveReportMaxChars(orch, 'o1', 12_000)).toBe(ORCHESTRATOR_DEFAULT_REPORT_MAX_CHARS);
    expect(resolveReportMaxChars({ ...orch, orchestration: { reportMaxChars: 800 } }, 'o1', 12_000)).toBe(800);
  });
  it('clamps a hand-edited value where it is used, and ignores junk', () => {
    const report = (reportMaxChars: unknown) => resolveReportMaxChars({ ...orch, orchestration: { reportMaxChars: reportMaxChars as number } }, 'o1', 12_000);
    expect(report(1e9)).toBe(12_000); // the cap cannot be removed through config.json
    expect(report(50_000)).toBe(12_000);
    expect(report(5)).toBe(200);
    for (const junk of [-1, 0, NaN, Infinity, '800', null]) expect(report(junk)).toBe(ORCHESTRATOR_DEFAULT_REPORT_MAX_CHARS);
  });
});

describe('shouldQueueCodexCompact', () => {
  const base = { eligible: true, window: 160_000 };
  it('queues when fresh contextUsage is over the window', () => {
    expect(shouldQueueCodexCompact({ ...base, contextUsage: { usedTokens: 170_000 } })).toBe(true);
  });
  it('does not queue at or under the window', () => {
    expect(shouldQueueCodexCompact({ ...base, contextUsage: { usedTokens: 160_000 } })).toBe(false);
    expect(shouldQueueCodexCompact({ ...base, contextUsage: { usedTokens: 10 } })).toBe(false);
  });
  it('falls back to inputTokens (what native Codex reports) without a usable contextUsage', () => {
    expect(shouldQueueCodexCompact({ ...base, inputTokens: 200_000 })).toBe(true);
    expect(shouldQueueCodexCompact({ ...base, contextUsage: { usedTokens: null }, inputTokens: 200_000 })).toBe(true);
    expect(shouldQueueCodexCompact({ ...base, contextUsage: { usedTokens: 500_000, isStale: true }, inputTokens: 1_000 })).toBe(false);
    expect(shouldQueueCodexCompact({ ...base, inputTokens: 1_000 })).toBe(false);
  });
  it('never queues for ineligible sessions, without a window, or when one is already queued', () => {
    expect(shouldQueueCodexCompact({ ...base, eligible: false, inputTokens: 999_999 })).toBe(false);
    expect(shouldQueueCodexCompact({ ...base, window: undefined, inputTokens: 999_999 })).toBe(false);
    expect(shouldQueueCodexCompact({ ...base, inputTokens: 999_999, alreadyQueued: true })).toBe(false);
    expect(shouldQueueCodexCompact({ ...base })).toBe(false);
  });
});

describe('decideCodexCompact loop guard', () => {
  const over = { eligible: true, window: 160_000, inputTokens: 200_000 };
  it('queues the first time and does not count it as futile', () => {
    expect(decideCodexCompact(over)).toEqual({ queue: true, futile: 0 });
  });
  it('counts a compaction that left the next real turn over the window, and stops after the limit', () => {
    let state = decideCodexCompact({ ...over, afterCompact: true, futile: 0 });
    expect(state).toEqual({ queue: true, futile: 1 });
    state = decideCodexCompact({ ...over, afterCompact: true, futile: state.futile });
    expect(state).toEqual({ queue: false, futile: CODEX_COMPACT_MAX_FUTILE });
    // still over, no compaction in between: stays stopped
    expect(decideCodexCompact({ ...over, futile: CODEX_COMPACT_MAX_FUTILE }).queue).toBe(false);
  });
  it('resets once usage is under the window again', () => {
    expect(decideCodexCompact({ ...over, inputTokens: 50_000, afterCompact: true, futile: 1 })).toEqual({ queue: false, futile: 0 });
    expect(decideCodexCompact({ ...over, futile: 1 }).queue).toBe(true);
  });
  it('never queues while one is queued', () => {
    expect(decideCodexCompact({ ...over, alreadyQueued: true }).queue).toBe(false);
  });
});
