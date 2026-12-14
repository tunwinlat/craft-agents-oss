/**
 * Video job polling: transient-error retries, Retry-After, job IDs in errors, adaptive backoff,
 * Venice COMPLETED without a file, and cancellation (#29 client side, #33).
 * Timings are injected (fake clock + recording sleep), so nothing here waits for real.
 */
import { afterAll, describe, expect, mock, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  generateImage, generateVideo, MediaCancelledError, MediaHttpError, MediaJobError, parseRetryAfter, sleep,
  type MediaEndpoint, type VideoPollOptions,
} from '../client.ts';
import type { MediaApiStyle, MediaModelDefinition } from '../types.ts';

// Streamed videos are staged in a per-file temp "session" (not os.tmpdir()) and removed afterwards (#31).
const MEDIA_SESSION = mkdtempSync(join(tmpdir(), 'craft-media-test-'));
const MEDIA_DIR = join(MEDIA_SESSION, 'data', 'media');
afterAll(() => rmSync(MEDIA_SESSION, { recursive: true, force: true }));

const MP4 = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 9, 9]);
const MODEL: MediaModelDefinition = { id: 'm', role: 'text-to-video' };

interface Call { url: string; method: string; signal?: AbortSignal | null }
type Route = (call: Call) => Response | Error | undefined;

function fakeEndpoint(style: MediaApiStyle, routes: Route[]) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const call: Call = { url: String(input), method: init?.method ?? 'GET', signal: init?.signal };
    calls.push(call);
    for (const route of routes) {
      const res = route(call);
      if (res instanceof Error) throw res;
      if (res) return res;
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  const ep: MediaEndpoint = { baseUrl: 'https://api.example.test/v1', apiKey: 'k', mediaDir: MEDIA_DIR, api: { style }, fetchImpl };
  return { ep, calls };
}

/** Fake clock: `sleep` records the delay and advances time instantly. */
function fakeTimers(extra: VideoPollOptions = {}, onSleep?: (ms: number) => void) {
  let t = 1_000_000;
  const delays: number[] = [];
  const options: VideoPollOptions = {
    sleep: async (ms, signal) => {
      if (signal?.aborted) throw new MediaCancelledError();
      delays.push(ms);
      t += ms;
      onSleep?.(ms);
    },
    now: () => t,
    ...extra,
  };
  return { options, delays };
}

const bin = (bytes: Uint8Array, type = 'video/mp4') => new Response(bytes, { headers: { 'content-type': type } });
const json = (value: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json', ...headers } });

const isCreate = (c: Call) => c.method === 'POST' && (c.url.endsWith('/videos') || c.url.endsWith('/video/queue'));
const isStatus = (c: Call) => (c.method === 'GET' && c.url.endsWith('/videos/vid_1')) || c.url.endsWith('/video/retrieve');
const statusCalls = (calls: Call[]) => calls.filter(isStatus).length;

/** Routes for one job whose status responses are scripted: `steps[i]` answers the i-th status check. */
function scripted(style: MediaApiStyle, steps: Array<() => Response | Error>, queue: Record<string, unknown> = {}) {
  let n = 0;
  return fakeEndpoint(style, [
    c => isCreate(c) ? (style === 'openai' ? json({ id: 'vid_1', status: 'queued' }) : json({ queue_id: 'q_1', ...queue })) : undefined,
    c => c.url.endsWith('/videos/vid_1/content') ? bin(MP4) : undefined,
    c => isStatus(c) ? (steps[Math.min(n++, steps.length - 1)]!)() : undefined,
    c => c.url === 'https://cdn.example.test/v.mp4' ? bin(MP4, 'application/octet-stream') : undefined,
  ]);
}

const pending = (style: MediaApiStyle, extra: Record<string, unknown> = {}) => () =>
  style === 'openai' ? json({ id: 'vid_1', status: 'in_progress', progress: 10, ...extra }) : json({ status: 'PROCESSING', ...extra });
const finished = (style: MediaApiStyle) => () =>
  style === 'openai' ? json({ id: 'vid_1', status: 'completed' }) : bin(MP4);
const http = (status: number, headers: Record<string, string> = {}) => () => json({ error: `upstream ${status}` }, status, headers);
const netError = () => () => new TypeError('fetch failed: ECONNRESET');

const JOB_ID: Record<MediaApiStyle, string> = { openai: 'vid_1', venice: 'q_1' };

describe.each(['openai', 'venice'] as const)('%s video polling', (style) => {
  test.each([
    ['429', http(429)],
    ['502', http(502)],
    ['503', http(503)],
    ['408', http(408)],
    ['network error', netError()],
  ])('a single %s mid-poll does not fail the job', async (_label, failure) => {
    const { ep, calls } = scripted(style, [pending(style), failure, pending(style), finished(style)]);
    const { options } = fakeTimers();
    const out = await generateVideo(ep, MODEL, { prompt: 'p' }, undefined, undefined, undefined, undefined, options);
    expect(out.mimeType).toBe('video/mp4');
    expect(statusCalls(calls)).toBe(4);
  });

  test('Retry-After (seconds) is honoured and clamped', async () => {
    const { ep } = scripted(style, [http(429, { 'retry-after': '7' }), http(503, { 'retry-after': '3600' }), finished(style)]);
    const { options, delays } = fakeTimers();
    await generateVideo(ep, MODEL, { prompt: 'p' }, undefined, undefined, undefined, undefined, options);
    expect(delays).toEqual([3_000, 7_000, 60_000]);
  });

  test('Retry-After as an HTTP-date is honoured', async () => {
    const date = new Date(Date.now() + 12_000).toUTCString();
    const { ep } = scripted(style, [http(429, { 'retry-after': date }), finished(style)]);
    const { options, delays } = fakeTimers();
    await generateVideo(ep, MODEL, { prompt: 'p' }, undefined, undefined, undefined, undefined, options);
    expect(delays[1]).toBeGreaterThan(9_000);
    expect(delays[1]).toBeLessThanOrEqual(12_000);
  });

  test('N consecutive failures fail the job with the job ID and a recovery hint', async () => {
    const { ep, calls } = scripted(style, [http(502)]);
    const { options, delays } = fakeTimers();
    const err = await generateVideo(ep, MODEL, { prompt: 'p' }, undefined, undefined, undefined, undefined, options).catch(e => e);
    expect(err).toBeInstanceOf(MediaJobError);
    expect(err.jobId).toBe(JOB_ID[style]);
    expect(err.message).toContain(JOB_ID[style]);
    expect(err.message).toContain('may still finish at the provider');
    expect(err.message).toContain('HTTP 502: upstream 502');
    expect(err.cause).toBeInstanceOf(Error);
    expect(statusCalls(calls)).toBe(5);
    // First wait 3 s; then failure delays double from the next poll interval (4.5 s), capped at 30 s.
    expect(delays).toEqual([3_000, 4_500, 9_000, 18_000, 30_000]);
  });

  test('a successful check resets the failure counter', async () => {
    const f = http(500);
    const { ep } = scripted(style, [f, f, f, f, pending(style), f, f, f, f, finished(style)]);
    const { options } = fakeTimers();
    const out = await generateVideo(ep, MODEL, { prompt: 'p' }, undefined, undefined, undefined, undefined, options);
    expect(out.mimeType).toBe('video/mp4');
  });

  test('a 400 during polling fails at once, with the job ID', async () => {
    const { ep, calls } = scripted(style, [pending(style), http(400), finished(style)]);
    const { options } = fakeTimers();
    const err = await generateVideo(ep, MODEL, { prompt: 'p' }, undefined, undefined, undefined, undefined, options).catch(e => e);
    expect(err).toBeInstanceOf(MediaJobError);
    expect(err.message).toContain('HTTP 400');
    expect(err.message).toContain(JOB_ID[style]);
    expect(statusCalls(calls)).toBe(2);
  });

  test('the overall deadline still applies, and its error names the job', async () => {
    const { ep } = scripted(style, [pending(style)]);
    const { options } = fakeTimers();
    const err = await generateVideo(ep, MODEL, { prompt: 'p' }, undefined, undefined, undefined, 60_000, options).catch(e => e);
    expect(err.message).toMatch(/timed out after 1 min/);
    expect(err.message).toContain(JOB_ID[style]);
    expect(err.mayStillFinish).toBe(true);
  });

  test('a failed job names the job, without the "may still finish" hint', async () => {
    const failed = style === 'openai'
      ? () => json({ id: 'vid_1', status: 'failed', error: { message: 'moderation' } })
      : () => json({ status: 'FAILED', error: 'moderation' });
    const { ep } = scripted(style, [failed]);
    const err = await generateVideo(ep, MODEL, { prompt: 'p' }, undefined, undefined, undefined, undefined, fakeTimers().options).catch(e => e);
    expect(err.message).toContain('moderation');
    expect(err.message).toContain(JOB_ID[style]);
    expect(err.mayStillFinish).toBe(false);
  });

  test('the first progress message names the job, and retries are reported', async () => {
    const { ep } = scripted(style, [http(502), finished(style)]);
    const progress: string[] = [];
    await generateVideo(ep, MODEL, { prompt: 'p' }, undefined, m => progress.push(m), undefined, undefined, fakeTimers().options);
    expect(progress[0]).toContain(JOB_ID[style]);
    expect(progress.some(p => p.includes('retrying in') && p.includes('HTTP 502'))).toBe(true);
  });

  test('poll intervals back off from ~3 s toward 20 s', async () => {
    const steps = [...Array(8).fill(pending(style)), finished(style)];
    const { ep } = scripted(style, steps);
    const { options, delays } = fakeTimers();
    await generateVideo(ep, MODEL, { prompt: 'p' }, undefined, undefined, undefined, undefined, options);
    expect(delays).toEqual([3_000, 4_500, 6_750, 10_125, 15_187.5, 20_000, 20_000, 20_000, 20_000]);
  });

  test('an already-aborted signal throws an AbortError before any request', async () => {
    const { ep, calls } = scripted(style, [finished(style)]);
    const ac = new AbortController();
    ac.abort();
    const err = await generateVideo(ep, MODEL, { prompt: 'p' }, undefined, undefined, ac.signal, undefined, fakeTimers().options).catch(e => e);
    expect(err).toBeInstanceOf(MediaCancelledError);
    expect(err.name).toBe('AbortError');
    expect(calls).toHaveLength(0);
  });
});

describe('abort mid-poll', () => {
  test('OpenAI: stops polling, skips the download, sends DELETE /videos/{id} on a fresh signal', async () => {
    const ac = new AbortController();
    const { ep, calls } = scripted('openai', [pending('openai'), pending('openai'), finished('openai')]);
    // Abort during the second wait.
    const { options } = fakeTimers({}, () => { if (statusCalls(calls) === 1) ac.abort(); });
    const err = await generateVideo(ep, MODEL, { prompt: 'p' }, undefined, undefined, ac.signal, undefined, options).catch(e => e);
    expect(err).toBeInstanceOf(MediaCancelledError);
    expect(err.name).toBe('AbortError');
    expect(err.jobId).toBe('vid_1');
    expect(err.message).toContain('vid_1');
    expect(statusCalls(calls)).toBe(1);
    expect(calls.some(c => c.url.endsWith('/content'))).toBe(false);
    const del = calls.filter(c => c.method === 'DELETE');
    expect(del.map(c => c.url)).toEqual(['https://api.example.test/v1/videos/vid_1']);
    expect(del[0]!.signal?.aborted).toBe(false);
  });

  test('OpenAI: abort while a status request is in flight also cancels; a failing DELETE is swallowed', async () => {
    const ac = new AbortController();
    const { ep, calls } = fakeEndpoint('openai', [
      c => isCreate(c) ? json({ id: 'vid_1' }) : undefined,
      c => c.method === 'DELETE' ? new TypeError('network down') : undefined,
      c => {
        if (!isStatus(c)) return undefined;
        ac.abort();
        return new DOMException('The operation was aborted.', 'AbortError');
      },
    ]);
    const err = await generateVideo(ep, MODEL, { prompt: 'p' }, undefined, undefined, ac.signal, undefined, fakeTimers().options).catch(e => e);
    expect(err).toBeInstanceOf(MediaCancelledError);
    expect(calls.filter(c => c.method === 'DELETE')).toHaveLength(1);
    expect(statusCalls(calls)).toBe(1);
  });

  test('OpenAI: abort with a real sleep stops within one interval', async () => {
    const ac = new AbortController();
    const { ep, calls } = scripted('openai', [pending('openai')]);
    const t0 = Date.now();
    setTimeout(() => ac.abort(), 20);
    const err = await generateVideo(ep, MODEL, { prompt: 'p' }, undefined, undefined, ac.signal, undefined, { initialPollMs: 10_000 }).catch(e => e);
    expect(err.name).toBe('AbortError');
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(statusCalls(calls)).toBe(0);
  });

  test('Venice: abort when the job completes skips the download; no cancel request (no endpoint)', async () => {
    const ac = new AbortController();
    const { ep, calls } = fakeEndpoint('venice', [
      c => isCreate(c) ? json({ queue_id: 'q_1', download_url: 'https://cdn.example.test/v.mp4' }) : undefined,
      c => {
        if (!isStatus(c)) return undefined;
        ac.abort(); // aborted after the provider answered
        return json({ status: 'COMPLETED' });
      },
      c => c.url === 'https://cdn.example.test/v.mp4' ? bin(MP4) : undefined,
    ]);
    const err = await generateVideo(ep, MODEL, { prompt: 'p' }, undefined, undefined, ac.signal, undefined, fakeTimers().options).catch(e => e);
    expect(err).toBeInstanceOf(MediaCancelledError);
    expect(err.message).toContain('q_1');
    expect(calls.some(c => c.url.startsWith('https://cdn.'))).toBe(false);
    expect(calls.filter(c => c.method === 'DELETE')).toHaveLength(0);
  });
});

describe('Venice specifics', () => {
  test('COMPLETED without a download URL or file fails promptly with the queue ID', async () => {
    const { ep, calls } = scripted('venice', [() => json({ status: 'COMPLETED' })]);
    const { options, delays } = fakeTimers();
    const err = await generateVideo(ep, MODEL, { prompt: 'p' }, undefined, undefined, undefined, undefined, options).catch(e => e);
    expect(err).toBeInstanceOf(MediaJobError);
    expect(err.message).toContain('q_1');
    expect(err.message).toContain('neither the file nor a download URL');
    expect(statusCalls(calls)).toBe(2); // one re-check, then fail
    expect(delays.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(6_000);
  });

  test('COMPLETED then the file on the re-check succeeds', async () => {
    const { ep } = scripted('venice', [() => json({ status: 'COMPLETED' }), finished('venice')]);
    const out = await generateVideo(ep, MODEL, { prompt: 'p' }, undefined, undefined, undefined, undefined, fakeTimers().options);
    expect(out.mimeType).toBe('video/mp4');
  });

  test('COMPLETED with a download URL downloads it; a failed download names the queue ID', async () => {
    const ok = scripted('venice', [() => json({ status: 'COMPLETED' })], { download_url: 'https://cdn.example.test/v.mp4' });
    expect((await generateVideo(ok.ep, MODEL, { prompt: 'p' }, undefined, undefined, undefined, undefined, fakeTimers().options)).mimeType).toBe('video/mp4');

    const bad = fakeEndpoint('venice', [
      c => isCreate(c) ? json({ queue_id: 'q_1', download_url: 'https://cdn.example.test/gone.mp4' }) : undefined,
      c => isStatus(c) ? json({ status: 'COMPLETED' }) : undefined,
      c => c.url.endsWith('gone.mp4') ? new Response('gone', { status: 410 }) : undefined,
    ]);
    const err = await generateVideo(bad.ep, MODEL, { prompt: 'p' }, undefined, undefined, undefined, undefined, fakeTimers().options).catch(e => e);
    expect(err.message).toContain('Could not download the generated video (HTTP 410)');
    expect(err.message).toContain('q_1');
    expect(err.message).toContain('may still finish');
  });

  test('average_execution_time schedules checks near the expected finish, then backs off when overdue', async () => {
    const at = (done: number) => pending('venice', { average_execution_time: 60_000, execution_duration: done });
    const { ep } = scripted('venice', [at(3_000), at(23_000), at(53_000), at(61_000), at(65_000), finished('venice')]);
    const { options, delays } = fakeTimers();
    const progress: string[] = [];
    await generateVideo(ep, MODEL, { prompt: 'p' }, undefined, m => progress.push(m), undefined, undefined, options);
    // first wait 3 s; then min(20 s, remaining) = 20 s, 20 s; remaining 7 s; overdue → 3 s, 4.5 s.
    expect(delays).toEqual([3_000, 20_000, 20_000, 7_000, 3_000, 4_500]);
    expect(progress.some(p => p.includes('~38%'))).toBe(true);
  });
});

describe('sleep()', () => {
  test('removes its abort listener when the timer fires', async () => {
    const ac = new AbortController();
    const add = mock(ac.signal.addEventListener.bind(ac.signal));
    const remove = mock(ac.signal.removeEventListener.bind(ac.signal));
    ac.signal.addEventListener = add as typeof ac.signal.addEventListener;
    ac.signal.removeEventListener = remove as typeof ac.signal.removeEventListener;
    await sleep(1, ac.signal);
    await sleep(1, ac.signal);
    expect(add).toHaveBeenCalledTimes(2);
    expect(remove).toHaveBeenCalledTimes(2);
    expect(remove.mock.calls[0]![0]).toBe('abort');
    expect(remove.mock.calls[0]![1]).toBe(add.mock.calls[0]![1]);
  });

  test('rejects immediately when the signal is already aborted, without a listener or timer', async () => {
    const ac = new AbortController();
    ac.abort();
    const add = mock(ac.signal.addEventListener.bind(ac.signal));
    ac.signal.addEventListener = add as typeof ac.signal.addEventListener;
    const t0 = Date.now();
    const err = await sleep(60_000, ac.signal).catch(e => e);
    expect(err).toBeInstanceOf(MediaCancelledError);
    expect(err.name).toBe('AbortError');
    expect(Date.now() - t0).toBeLessThan(100);
    expect(add).not.toHaveBeenCalled();
  });

  test('rejects at once when aborted mid-wait', async () => {
    const ac = new AbortController();
    const t0 = Date.now();
    setTimeout(() => ac.abort(), 5);
    await expect(sleep(60_000, ac.signal)).rejects.toBeInstanceOf(MediaCancelledError);
    expect(Date.now() - t0).toBeLessThan(1_000);
  });
});

describe('typed HTTP errors', () => {
  test('call() throws MediaHttpError with the same message, status and Retry-After', async () => {
    const { ep } = fakeEndpoint('openai', [() => json({ error: { message: 'slow down' } }, 429, { 'retry-after': '5' })]);
    const err = await generateImage(ep, { id: 'gpt-image-1', role: 'image' }, { prompt: 'p' }).catch(e => e);
    expect(err).toBeInstanceOf(MediaHttpError);
    expect(err.message).toBe('Provider returned HTTP 429: slow down');
    expect(err.status).toBe(429);
    expect(err.retryAfterMs).toBe(5_000);
  });

  test('parseRetryAfter handles seconds, HTTP-dates and junk', () => {
    const now = Date.parse('2026-12-13T00:00:00Z');
    expect(parseRetryAfter('3', now)).toBe(3_000);
    expect(parseRetryAfter('1.5', now)).toBe(1_500);
    expect(parseRetryAfter('Sun, 13 Dec 2026 00:00:30 GMT', now)).toBe(30_000);
    expect(parseRetryAfter('Sat, 12 Dec 2026 00:00:00 GMT', now)).toBe(0);
    expect(parseRetryAfter('soon', now)).toBeUndefined();
    expect(parseRetryAfter(null, now)).toBeUndefined();
    expect(parseRetryAfter('-5', now)).toBeUndefined();
  });
});
