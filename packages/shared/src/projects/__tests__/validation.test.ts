import { describe, expect, it } from 'bun:test'
import type { ProjectConfig } from '../types.ts'
import { clampOrchestrationValue, ProjectPatchError, validateOrchestrationSettings, validateProjectPatch } from '../validation.ts'

const existing: ProjectConfig = { id: 'proj_1', slug: 'one', name: 'One', createdAt: 1, updatedAt: 1 }
const orchestrating: ProjectConfig = { ...existing, mode: 'orchestration', orchestratorSessionId: 'sess_1' }

describe('validateProjectPatch (strict allowlist)', () => {
  it('passes the editable fields through; null clears', () => {
    expect(validateProjectPatch({ name: 'New', description: 'd', details: 'x', workingDirectory: '/w', colorTheme: 'ocean', color: '#336699', archivedAt: 5 }, existing))
      .toEqual({ name: 'New', description: 'd', details: 'x', workingDirectory: '/w', colorTheme: 'ocean', color: '#336699', archivedAt: 5 });
    expect(validateProjectPatch({ description: null, archivedAt: null }, existing)).toEqual({ description: undefined, archivedAt: undefined });
  });

  it('rejects a non-object patch', () => {
    for (const bad of [null, undefined, 'x', 3, []]) expect(() => validateProjectPatch(bad, existing)).toThrow(ProjectPatchError);
  });

  it('rejects an unknown or ill-typed mode, and any mode at all (setMode owns it)', () => {
    for (const bad of ['orchestrate', '', 1, null, undefined, {}]) {
      expect(() => validateProjectPatch({ mode: bad }, existing)).toThrow(/Unknown project mode/);
    }
    // Even the current value: the client has no business sending it
    expect(() => validateProjectPatch({ mode: 'standard' }, existing)).toThrow(/projects:setMode/);
    expect(() => validateProjectPatch({ mode: 'orchestration' }, orchestrating)).toThrow(/projects:setMode/);
  });

  it('never lets a client send orchestratorSessionId, not even the current value', () => {
    for (const value of ['sess_evil', 'sess_1', undefined, null]) {
      expect(() => validateProjectPatch({ orchestratorSessionId: value }, orchestrating)).toThrow(/set by the server/);
    }
  });

  it('rejects identity fields and unknown keys, even next to valid ones', () => {
    for (const key of ['id', 'slug', 'createdAt', 'updatedAt', 'isAdmin', '__proto__x']) {
      expect(() => validateProjectPatch({ name: 'ok', [key]: 'x' }, existing)).toThrow(new RegExp(`Cannot update ${key}`));
    }
  });

  it('checks field types and sizes', () => {
    expect(() => validateProjectPatch({ name: '' }, existing)).toThrow(/empty/);
    expect(() => validateProjectPatch({ name: 5 }, existing)).toThrow(/string/);
    expect(() => validateProjectPatch({ details: 'x'.repeat(50_001) }, existing)).toThrow(/too long/);
    expect(() => validateProjectPatch({ workingDirectory: 'a\0b' }, existing)).toThrow(/string/);
    expect(() => validateProjectPatch({ archivedAt: 'yesterday' }, existing)).toThrow(/timestamp/);
    expect(() => validateProjectPatch({ archivedAt: -1 }, existing)).toThrow(/timestamp/);
    expect(() => validateProjectPatch({ kanbanColumns: 'x' }, existing)).toThrow(/kanbanColumns/);
    expect(() => validateProjectPatch({ kanbanColumns: [{ id: 1 }] }, existing)).toThrow(/column/);
    expect(validateProjectPatch({ kanbanColumns: [{ id: 'todo', name: 'To do' }] }, existing)).toEqual({ kanbanColumns: [{ id: 'todo', name: 'To do' }] });
  });

  it('validates orchestration numbers', () => {
    expect(validateProjectPatch({ orchestration: { compactWindow: 100_000, reportMaxChars: 1_000 } }, existing))
      .toEqual({ orchestration: { compactWindow: 100_000, reportMaxChars: 1_000 } });
    expect(validateProjectPatch({ orchestration: null }, existing)).toEqual({ orchestration: undefined });
    expect(() => validateProjectPatch({ orchestration: { reportMaxChars: 1e9 } }, existing)).toThrow(/reportMaxChars/);
  });
});

describe('clampOrchestrationValue', () => {
  const range = { min: 200, max: 12_000 };
  it('clamps hand-edited values and falls back for junk', () => {
    expect(clampOrchestrationValue(1e9, range, 1500)).toBe(12_000);
    expect(clampOrchestrationValue(-5, range, 1500)).toBe(200);
    expect(clampOrchestrationValue(1500.9, range, 1)).toBe(1500);
    for (const bad of ['1500', NaN, Infinity, undefined, null]) expect(clampOrchestrationValue(bad, range, 1500)).toBe(1500);
  });
});

describe('validateOrchestrationSettings', () => {
  it('rejects out-of-range, fractional, non-numeric and unknown values', () => {
    for (const bad of [
      { compactWindow: 10 }, { compactWindow: 31_999 }, { compactWindow: 5_000_000 }, { compactWindow: 100_000.5 }, { compactWindow: '160000' }, { compactWindow: NaN },
      { reportMaxChars: 5 }, { reportMaxChars: 50_000 }, { reportMaxChars: -1 }, { reportMaxChars: Infinity },
      { teamIdleHideMs: 5 }, 'x', 5, [],
    ]) {
      expect(() => validateOrchestrationSettings(bad)).toThrow(ProjectPatchError)
    }
  })
  it('accepts an empty object and the bounds', () => {
    expect(validateOrchestrationSettings({})).toEqual({})
    expect(validateOrchestrationSettings({ compactWindow: 32_000, reportMaxChars: 12_000 })).toEqual({ compactWindow: 32_000, reportMaxChars: 12_000 })
  })
})
