import type { SessionToolContext, CreateProjectToolInput } from '../context.ts';
import type { ToolResult } from '../types.ts';
import { successResponse, errorResponse } from '../response.ts';

export type CreateProjectArgs = CreateProjectToolInput;

/**
 * create_project: create a workspace project from chat. All validation (name clash, working
 * directory, caller restrictions) is enforced by the backend behind ctx.createProject: the schema
 * only bounds sizes.
 */
export async function handleCreateProject(ctx: SessionToolContext, args: CreateProjectArgs): Promise<ToolResult> {
  if (!ctx.createProject) {
    return errorResponse('create_project is not available in this context.');
  }
  if (!args.name?.trim()) {
    return errorResponse('name is required.');
  }
  try {
    const result = await ctx.createProject(args);
    return successResponse(JSON.stringify(result, null, 2));
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    return errorResponse(`Could not create the project: ${message}`);
  }
}
