/**
 * #29: the media tool handlers pass the call's signal and progress sink to the backend, and a
 * cancelled call ends with one plain line, not an error dump.
 */
import { describe, expect, test } from 'bun:test';
import type { MediaCapability, MediaToolOutput, SessionToolCallOptions, SessionToolContext } from '../context.ts';
import { handleEditImage, handleGenerateImage, handleGenerateVideo } from './media.ts';

const OUTPUT: MediaToolOutput = { path: '/s/data/media/video.mp4', kind: 'video', model: 'vid', connectionName: 'Venice' };

function contextWith(impl: (req: unknown, call?: SessionToolCallOptions) => Promise<MediaToolOutput>) {
  const calls: Array<SessionToolCallOptions | undefined> = [];
  const media: MediaCapability = {
    describe: () => '',
    generateImage: (req, call) => { calls.push(call); return impl(req, call); },
    editImage: (req, call) => { calls.push(call); return impl(req, call); },
    generateVideo: (req, call) => { calls.push(call); return impl(req, call); },
  };
  return { ctx: { media } as unknown as SessionToolContext, calls };
}

const text = (r: { content: Array<{ text: string }> }) => r.content.map(c => c.text).join('\n');

describe('media handlers: call options (#29)', () => {
  test('the signal and progress sink go to the backend unchanged', async () => {
    const { ctx, calls } = contextWith(async (_req, call) => { call?.onProgress?.('Generating video (~10%, 5s)'); return OUTPUT; });
    const controller = new AbortController();
    const progress: string[] = [];
    const call = { signal: controller.signal, onProgress: (m: string) => progress.push(m) };
    const result = await handleGenerateVideo(ctx, { prompt: 'p' }, call);
    expect(result.isError).toBeFalsy();
    expect(calls[0]).toBe(call);
    expect(progress).toEqual(['Generating video (~10%, 5s)']);
    await handleGenerateImage(ctx, { prompt: 'p' }, call);
    await handleEditImage(ctx, { prompt: 'p' }, call);
    expect(calls).toEqual([call, call, call]);
  });

  test('Stop: a clean "cancelled" result, with the provider job when known', async () => {
    const controller = new AbortController();
    const { ctx } = contextWith(async () => {
      controller.abort();
      throw Object.assign(new Error('This operation was aborted'), { name: 'AbortError', jobId: 'video_123' });
    });
    const result = await handleGenerateVideo(ctx, { prompt: 'p' }, { signal: controller.signal });
    expect(result.isError).toBe(true);
    expect(text(result)).toBe('[ERROR] Video generation cancelled (provider job video_123).');
  });

  test('an AbortError without a fired signal (the client\'s own) is a cancellation too', async () => {
    const { ctx } = contextWith(async () => { throw Object.assign(new Error('aborted'), { name: 'AbortError' }); });
    expect(text(await handleGenerateImage(ctx, { prompt: 'p' }))).toBe('[ERROR] Image generation cancelled.');
    expect(text(await handleEditImage(ctx, { prompt: 'p' }))).toBe('[ERROR] Image edit cancelled.');
  });

  test('a call cancelled before it starts never reaches the backend', async () => {
    const { ctx, calls } = contextWith(async () => OUTPUT);
    const result = await handleGenerateVideo(ctx, { prompt: 'p' }, { signal: AbortSignal.abort() });
    expect(text(result)).toBe('[ERROR] Video generation cancelled.');
    expect(calls).toHaveLength(0);
  });

  test('other failures keep their message', async () => {
    const { ctx } = contextWith(async () => { throw new Error('This session no longer exists; the result was not saved.'); });
    const result = await handleGenerateVideo(ctx, { prompt: 'p' }, { signal: new AbortController().signal });
    expect(result.isError).toBe(true);
    expect(text(result)).toBe('[ERROR] This session no longer exists; the result was not saved.');
  });
});
