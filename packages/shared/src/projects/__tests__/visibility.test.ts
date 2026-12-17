/**
 * Tests for project visibility rules (isProjectScoped).
 * See docs/design/project-orchestration.md §4.
 */
import { describe, it, expect } from 'bun:test';
import { isProjectScoped } from '../visibility.ts';

describe('isProjectScoped', () => {
  it('is false for a session with no project', () => {
    expect(isProjectScoped({})).toBe(false);
  });

  it('is true for a session bound to a project', () => {
    expect(isProjectScoped({ projectId: 'proj-1' })).toBe(true);
    expect(isProjectScoped({ projectId: 'proj-1', isPrivate: false })).toBe(true);
  });

  it('is false for a private session even when bound to a project (private wins)', () => {
    expect(isProjectScoped({ projectId: 'proj-1', isPrivate: true })).toBe(false);
  });

  it('is false when projectId is null or empty', () => {
    expect(isProjectScoped({ projectId: null })).toBe(false);
    expect(isProjectScoped({ projectId: null, isPrivate: true })).toBe(false);
    expect(isProjectScoped({ projectId: '' })).toBe(false);
  });
});
