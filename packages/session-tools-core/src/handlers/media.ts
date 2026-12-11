import type { MediaToolOutput, MediaToolRequest, SessionToolContext } from '../context.ts';
import type { ToolResult } from '../types.ts';
import { errorResponse, successResponse } from '../response.ts';

/**
 * Image and video generation tools. The work happens in the backend-provided `ctx.media`
 * (provider connections, credentials, the session's media folder).
 */

function unavailable(): ToolResult {
  return errorResponse('Media generation is not available in this session.');
}

function describeOutput(out: MediaToolOutput, verb: string): string {
  const block = out.kind === 'video' ? 'video-preview' : 'image-preview';
  return [
    `${verb} with ${out.model} on ${out.connectionName}${out.chosenInChat ? ' (the model the user picked for this chat)' : ''}.`,
    ...(out.note ? [out.note] : []),
    `Saved to: ${out.path}`,
    ...(out.source ? [`Made from: ${out.source}`] : []),
    '',
    'Show it to the user by including this block in your reply:',
    '',
    '```' + block,
    JSON.stringify({ src: out.path, title: out.kind === 'video' ? 'Generated video' : 'Generated image' }, null, 2),
    '```',
  ].join('\n');
}

async function run(ctx: SessionToolContext, verb: string, task: (media: NonNullable<SessionToolContext['media']>) => Promise<MediaToolOutput>): Promise<ToolResult> {
  if (!ctx.media) return unavailable();
  try {
    return successResponse(describeOutput(await task(ctx.media), verb));
  } catch (error) {
    return errorResponse(error instanceof Error ? error.message : String(error));
  }
}

export async function handleListMediaModels(ctx: SessionToolContext): Promise<ToolResult> {
  if (!ctx.media) return unavailable();
  return successResponse(ctx.media.describe());
}

export async function handleGenerateImage(ctx: SessionToolContext, args: MediaToolRequest): Promise<ToolResult> {
  return run(ctx, 'Generated an image', media => media.generateImage(args));
}

export async function handleEditImage(ctx: SessionToolContext, args: MediaToolRequest): Promise<ToolResult> {
  return run(ctx, 'Edited the image', media => media.editImage(args));
}

export async function handleGenerateVideo(ctx: SessionToolContext, args: MediaToolRequest): Promise<ToolResult> {
  return run(ctx, args.image ? 'Animated the image into a video' : 'Generated a video', media => media.generateVideo(args));
}
