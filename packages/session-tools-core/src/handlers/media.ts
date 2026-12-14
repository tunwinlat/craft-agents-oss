import type { MediaToolOutput, MediaToolRequest, SessionToolCallOptions, SessionToolContext } from '../context.ts';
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

/** The call was cancelled: its signal fired, or the work stopped with an abort error. */
export function isMediaCancellation(error: unknown, call?: SessionToolCallOptions): boolean {
  if (call?.signal?.aborted) return true;
  const name = (error as { name?: unknown } | null)?.name;
  return name === 'AbortError';
}

async function run(
  ctx: SessionToolContext,
  verb: string,
  cancelled: string,
  call: SessionToolCallOptions | undefined,
  task: (media: NonNullable<SessionToolContext['media']>) => Promise<MediaToolOutput>,
): Promise<ToolResult> {
  if (!ctx.media) return unavailable();
  if (call?.signal?.aborted) return errorResponse(cancelled);
  try {
    return successResponse(describeOutput(await task(ctx.media), verb));
  } catch (error) {
    // A stop is not a failure to report: one plain line, never the abort's stack or "This operation was
    // aborted". The provider job's id, when there was one (MediaCancelledError.jobId), is kept.
    if (isMediaCancellation(error, call)) {
      const jobId = (error as { jobId?: unknown } | null)?.jobId;
      return errorResponse(typeof jobId === 'string' && jobId ? `${cancelled.replace(/\.$/, '')} (provider job ${jobId}).` : cancelled);
    }
    return errorResponse(error instanceof Error ? error.message : String(error));
  }
}

export async function handleListMediaModels(ctx: SessionToolContext): Promise<ToolResult> {
  if (!ctx.media) return unavailable();
  return successResponse(ctx.media.describe());
}

export async function handleGenerateImage(ctx: SessionToolContext, args: MediaToolRequest, call?: SessionToolCallOptions): Promise<ToolResult> {
  return run(ctx, 'Generated an image', 'Image generation cancelled.', call, media => media.generateImage(args, call));
}

export async function handleEditImage(ctx: SessionToolContext, args: MediaToolRequest, call?: SessionToolCallOptions): Promise<ToolResult> {
  return run(ctx, 'Edited the image', 'Image edit cancelled.', call, media => media.editImage(args, call));
}

export async function handleGenerateVideo(ctx: SessionToolContext, args: MediaToolRequest, call?: SessionToolCallOptions): Promise<ToolResult> {
  return run(ctx, args.image ? 'Animated the image into a video' : 'Generated a video', 'Video generation cancelled.', call, media => media.generateVideo(args, call));
}
