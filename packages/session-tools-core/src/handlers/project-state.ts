import type { SessionToolContext, ProjectStateUpdateInput } from '../context.ts';
import type { ToolResult } from '../types.ts';
import { successResponse, errorResponse } from '../response.ts';

export type ProjectStateUpdateArgs = ProjectStateUpdateInput;

/**
 * project_state_update — replace the project's STATE.md ledger. Only the project's orchestrator may
 * write it; the check, the size cap, the rate limit and the atomic write live behind
 * ctx.updateProjectState (SessionManager + @craft-agent/shared/projects), whose refusals reach the
 * agent as the error text.
 */
export async function handleProjectStateUpdate(
  ctx: SessionToolContext,
  args: ProjectStateUpdateArgs
): Promise<ToolResult> {
  if (!ctx.updateProjectState) {
    return errorResponse('project_state_update is not available in this context.');
  }
  if (!args.content?.trim()) {
    return errorResponse('content is required: send the whole new state ledger.');
  }

  try {
    const result = await ctx.updateProjectState(args);
    if (!result.changed) return successResponse('State unchanged: the ledger already holds this content.');
    return successResponse(`Saved the state ledger to ${result.path} (${result.chars}/${result.maxChars} characters).`);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    return errorResponse(`Could not update the state: ${message}`);
  }
}
