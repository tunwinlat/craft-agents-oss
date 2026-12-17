import { describe, it, expect } from 'bun:test';
import { fixedOrchestratorName, isReplaceableOrchestratorName, legacyOrchestratorSessionName, orchestratorDisplayName, orchestratorSessionName } from '../orchestrator-name.ts';

const orch = { name: 'Atlas', mode: 'orchestration' as const, orchestratorSessionId: 'o1' };

describe('orchestratorSessionName', () => {
  it('is "<Project> · Orchestrator"', () => {
    expect(orchestratorSessionName('Atlas')).toBe('Atlas · Orchestrator');
    expect(orchestratorSessionName('  Atlas  ')).toBe('Atlas · Orchestrator');
  });
});

describe('fixedOrchestratorName', () => {
  it('applies only to the orchestrator of an orchestration project', () => {
    expect(fixedOrchestratorName(orch, 'o1')).toBe('Atlas · Orchestrator');
    expect(fixedOrchestratorName(orch, 'other')).toBeUndefined();
    expect(fixedOrchestratorName({ ...orch, mode: 'standard' }, 'o1')).toBeUndefined();
    expect(fixedOrchestratorName({ name: 'Atlas', orchestratorSessionId: 'o1' }, 'o1')).toBeUndefined();
    expect(fixedOrchestratorName(null, 'o1')).toBeUndefined();
    expect(fixedOrchestratorName(orch, undefined)).toBeUndefined();
  });
});

describe('orchestratorDisplayName', () => {
  it('shows the fixed name for the orchestrator whatever the stored name is', () => {
    expect(orchestratorDisplayName(orch, { id: 'o1', name: 'Please summarise the backlog…' })).toBe('Atlas · Orchestrator');
    expect(orchestratorDisplayName(orch, { id: 'o1' })).toBe('Atlas · Orchestrator');
  });
  it('follows a project rename without any stored change', () => {
    expect(orchestratorDisplayName({ ...orch, name: 'Atlas Prime' }, { id: 'o1', name: 'Atlas · Orchestrator' })).toBe('Atlas Prime · Orchestrator');
  });
  it('leaves every other session, and a standard-mode project, on its own name', () => {
    expect(orchestratorDisplayName(orch, { id: 's2', name: 'Notes' })).toBe('Notes');
    expect(orchestratorDisplayName({ ...orch, mode: 'standard' }, { id: 'o1', name: 'My name' })).toBe('My name');
    expect(orchestratorDisplayName(orch, { id: 's2', name: null })).toBeUndefined();
  });
});

describe('isReplaceableOrchestratorName', () => {
  it('replaces only a name the app gave: none, the auto title, the legacy name, the previous fixed name', () => {
    expect(legacyOrchestratorSessionName(' Atlas ')).toBe('Atlas orchestrator');
    expect(isReplaceableOrchestratorName({}, 'Atlas')).toBe(true);
    expect(isReplaceableOrchestratorName({ name: '  ' }, 'Atlas')).toBe(true);
    expect(isReplaceableOrchestratorName({ name: 'Plan the rele…', autoTitle: 'Plan the rele…' }, 'Atlas')).toBe(true);
    expect(isReplaceableOrchestratorName({ name: 'Atlas orchestrator' }, 'Atlas')).toBe(true);
    expect(isReplaceableOrchestratorName({ name: 'ATLAS Orchestrator' }, 'Atlas')).toBe(true);
    expect(isReplaceableOrchestratorName({ name: 'Atlas · Orchestrator' }, 'Atlas Prime', 'Atlas')).toBe(true);
    expect(isReplaceableOrchestratorName({ name: 'Atlas orchestrator' }, 'Atlas Prime', 'Atlas')).toBe(true);
  });

  it('keeps a name the user chose', () => {
    expect(isReplaceableOrchestratorName({ name: 'Release planning' }, 'Atlas')).toBe(false);
    expect(isReplaceableOrchestratorName({ name: 'Release planning', autoTitle: 'Plan the rele…' }, 'Atlas')).toBe(false);
    // a fixed-looking name is only "previous" when a rename names that project
    expect(isReplaceableOrchestratorName({ name: 'Atlas · Orchestrator' }, 'Atlas Prime')).toBe(false);
    expect(isReplaceableOrchestratorName({ name: 'Other · Orchestrator' }, 'Atlas Prime', 'Atlas')).toBe(false);
    // another project's legacy name is not this project's
    expect(isReplaceableOrchestratorName({ name: 'Beta orchestrator' }, 'Atlas')).toBe(false);
  });
});
