import { describe, it, expect } from 'bun:test';
import { fixedOrchestratorName, orchestratorDisplayName, orchestratorSessionName } from '../orchestrator-name.ts';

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
