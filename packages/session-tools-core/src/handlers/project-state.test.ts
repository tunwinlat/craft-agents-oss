import { describe, it, expect } from 'bun:test';
import { handleProjectStateUpdate } from './project-state.ts';
import type { SessionToolContext, ProjectStateUpdateInput, ProjectStateUpdateResult } from '../context.ts';

function createCtx(update: (input: ProjectStateUpdateInput) => Promise<ProjectStateUpdateResult>) {
  const calls: ProjectStateUpdateInput[] = [];
  const ctx = { updateProjectState: async (input: ProjectStateUpdateInput) => { calls.push(input); return update(input); } } as unknown as SessionToolContext;
  return { ctx, calls };
}

describe('handleProjectStateUpdate', () => {
  it('saves and names the file and size', async () => {
    const { ctx, calls } = createCtx(async () => ({ path: '/ws/projects/p/STATE.md', chars: 120, maxChars: 6000, changed: true }));
    const result = await handleProjectStateUpdate(ctx, { content: '# Goals' });
    expect(result.isError).toBeFalsy();
    expect(calls).toEqual([{ content: '# Goals' }]);
    expect(result.content[0].text).toBe('Saved the state ledger to /ws/projects/p/STATE.md (120/6000 characters).');
  });

  it('reports an unchanged ledger as such', async () => {
    const { ctx } = createCtx(async () => ({ path: '/p', chars: 3, maxChars: 6000, changed: false }));
    const result = await handleProjectStateUpdate(ctx, { content: 'abc' });
    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('unchanged');
  });

  it('surfaces the orchestrator-only refusal, pointing at project_memory_append', async () => {
    const { ctx } = createCtx(async () => { throw new Error("Only the project's orchestrator chat can update the project state. Use project_memory_append instead."); });
    const result = await handleProjectStateUpdate(ctx, { content: 'x' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('Only the project');
    expect(result.content[0].text).toContain('project_memory_append');
  });

  it('rejects blank content without calling the callback', async () => {
    const { ctx, calls } = createCtx(async () => { throw new Error('unreachable'); });
    const result = await handleProjectStateUpdate(ctx, { content: ' \n' });
    expect(result.isError).toBe(true);
    expect(calls).toEqual([]);
  });

  it('degrades when the callback is not available', async () => {
    const result = await handleProjectStateUpdate({} as SessionToolContext, { content: 'x' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('not available');
  });
});
