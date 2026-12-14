/**
 * Integration of #31 (safe downloads, caps, streamed outputs) with #33 (video polling) and #29
 * (cancellation, deleted sessions): body caps on job/status/error responses, policy errors not
 * retried, no `.partial-*` file left behind on abort, and the media folder guard.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateVideo, MediaCancelledError, type MediaEndpoint, type VideoPollOptions } from '../client.ts';
import { MediaTooLargeError, UnsafeUrlError, writeBodyToTempFile } from '../safe-fetch.ts';
import { MediaStore } from '../store.ts';
import type { MediaApiStyle } from '../types.ts';

const MB = 1024 * 1024;
const MP4 = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 9, 9, 9, 9]);
const VIDEO = { id: 'v', role: 'text-to-video' as const };

const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });

/** A session folder with `data/media` as the staging dir (created lazily by the client). */
function session(): { root: string; mediaDir: string } {
  const root = mkdtempSync(join(tmpdir(), 'craft-media-int-'));
  roots.push(root);
  return { root, mediaDir: join(root, 'data', 'media') };
}

const partials = (dir: string) => (existsSync(dir) ? readdirSync(dir).filter(f => f.startsWith('.partial-')) : []);

/** Instant polling: no real sleeps. */
const fast: VideoPollOptions = { initialPollMs: 1, maxPollMs: 1, maxFailureDelayMs: 1, sleep: async () => {} };

function endpoint(style: MediaApiStyle, route: (url: string, init?: RequestInit) => Response | undefined, mediaDir?: string) {
  const calls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    return route(url, init) ?? new Response('not found', { status: 404 });
  }) as typeof fetch;
  const ep: MediaEndpoint = { baseUrl: 'https://api.example.com/v1', apiKey: 'k', api: { style }, fetchImpl, ...(mediaDir && { mediaDir }) };
  return { ep, calls };
}

/** The rejection of a promise that must fail. */
const failure = (p: Promise<unknown>) => p.then(() => { throw new Error('expected a failure'); }, (e: unknown) => e as Error);

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });

/** A JSON-ish body of `total` bytes, streamed without content-length; `sent()` counts pulled bytes. */
function bigBody(total: number, prefix = '{"id":"') {
  let sent = 0;
  const chunk = new TextEncoder().encode('x'.repeat(64 * 1024));
  const stream = new ReadableStream<Uint8Array>({
    start(c) { c.enqueue(new TextEncoder().encode(prefix)); },
    pull(c) { if (sent >= total) return c.close(); sent += chunk.length; c.enqueue(chunk); },
  });
  return { stream, sent: () => sent };
}

describe('non-media bodies are capped', () => {
  test('an oversized job JSON fails without being read to the end (and is not retried)', async () => {
    const body = bigBody(64 * MB);
    const { ep, calls } = endpoint('openai', url => (url.endsWith('/videos') ? new Response(body.stream, { headers: { 'content-type': 'application/json' } }) : undefined));
    await expect(generateVideo(ep, VIDEO, { prompt: 'p' }, undefined, undefined, undefined, 60_000, fast)).rejects.toBeInstanceOf(MediaTooLargeError);
    expect(body.sent()).toBeLessThan(4 * MB);
    expect(calls).toHaveLength(1);
  });

  test('an oversized status JSON is a final error, not five retries', async () => {
    let polls = 0;
    const { ep } = endpoint('openai', url => {
      if (url.endsWith('/videos')) return json({ id: 'vid_1' });
      if (url.endsWith('/videos/vid_1')) { polls++; return new Response(bigBody(64 * MB).stream, { headers: { 'content-type': 'application/json' } }); }
      return undefined;
    });
    await expect(generateVideo(ep, VIDEO, { prompt: 'p' }, undefined, undefined, undefined, 60_000, fast)).rejects.toThrow(/too large/i);
    expect(polls).toBe(1);
  });

  test('error text: only a prefix is read; the message stays short', async () => {
    const body = bigBody(64 * MB, '{"error":"');
    const { ep } = endpoint('openai', url => (url.endsWith('/videos') ? new Response(body.stream, { status: 400 }) : undefined));
    const error = await failure(generateVideo(ep, VIDEO, { prompt: 'p' }, undefined, undefined, undefined, 60_000, fast));
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toStartWith('Provider returned HTTP 400');
    expect(error.message.length).toBeLessThan(1_100);
    expect(body.sent()).toBeLessThan(MB);
  });
});

describe('policy errors inside the poll loop are not retried', () => {
  test('a content redirect to a metadata address fails once, without the key', async () => {
    let content = 0;
    const { ep, calls } = endpoint('openai', url => {
      if (url.endsWith('/videos')) return json({ id: 'vid_2' });
      if (url.endsWith('/videos/vid_2')) return json({ status: 'completed' });
      if (url.endsWith('/videos/vid_2/content')) { content++; return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } }); }
      return undefined;
    });
    const error = await failure(generateVideo(ep, VIDEO, { prompt: 'p' }, undefined, undefined, undefined, 60_000, fast));
    expect(String(error.message)).toContain('only https');
    expect((error.cause ?? error) instanceof UnsafeUrlError || error instanceof UnsafeUrlError).toBe(true);
    expect(content).toBe(1);
    expect(calls.some(c => c.includes('169.254'))).toBe(false);
  });
});

describe('streamed outputs never outlive a cancelled job', () => {
  test('abort racing the end of the download: either saved-able output or no .partial file', async () => {
    let cancelled = 0;
    for (let i = 0; i < 25; i++) {
      const { mediaDir } = session();
      const controller = new AbortController();
      const { ep } = endpoint('venice', url => {
        if (url.endsWith('/video/queue')) return json({ queue_id: `q${i}` });
        if (url.endsWith('/video/retrieve')) {
          let sent = false;
          return new Response(new ReadableStream<Uint8Array>({
            pull(c) {
              if (sent) {
                c.close();
                // Abort around the moment the temp file is finished (varying the exact turn).
                if (i % 3 === 0) queueMicrotask(() => controller.abort());
                else if (i % 3 === 1) setImmediate(() => controller.abort());
                else setTimeout(() => controller.abort(), i % 5);
                return;
              }
              sent = true;
              c.enqueue(MP4);
            },
          }), { headers: { 'content-type': 'video/mp4' } });
        }
        return undefined;
      }, mediaDir);
      const result = await generateVideo(ep, VIDEO, { prompt: 'p' }, undefined, undefined, controller.signal, 60_000, fast).then(
        out => ({ out }), error => ({ error }),
      );
      if ('error' in result) {
        cancelled++;
        expect(result.error).toBeInstanceOf(MediaCancelledError);
        expect(partials(mediaDir)).toEqual([]);
      } else {
        expect(existsSync(result.out.filePath!)).toBe(true);
      }
    }
    expect(cancelled).toBeGreaterThan(0);
  });

  test('aborted after the job finished: the cancelled job deletes its streamed file', async () => {
    const { mediaDir } = session();
    const controller = new AbortController();
    const { ep } = endpoint('venice', url => {
      if (url.endsWith('/video/queue')) return json({ queue_id: 'q', download_url: 'https://cdn.example.net/v.mp4' });
      if (url.endsWith('/video/retrieve')) return json({ status: 'COMPLETED' });
      if (url === 'https://cdn.example.net/v.mp4') return new Response(MP4, { headers: { 'content-type': 'video/mp4' } });
      return undefined;
    }, mediaDir);
    // The download resolves; the abort lands before runVideoJob looks at the signal again.
    const pending = generateVideo(ep, VIDEO, { prompt: 'p' }, undefined, undefined, controller.signal, 60_000, fast);
    const watcher = setInterval(() => { if (partials(mediaDir).length) { controller.abort(); clearInterval(watcher); } }, 0);
    const result = await pending.then(out => ({ out }), error => ({ error }));
    clearInterval(watcher);
    if ('error' in result) expect(partials(mediaDir)).toEqual([]);
    else expect(existsSync(result.out.filePath!)).toBe(true);
  });
});

describe('media folder guard (#29) and .partial staging (#31) agree', () => {
  test('staging creates data/media inside an existing session (data may be missing); never for a deleted one', async () => {
    const { root, mediaDir } = session();
    const out = await writeBodyToTempFile(new Response(MP4), MB, undefined, mediaDir);
    expect(out.filePath.startsWith(join(mediaDir, '.partial-'))).toBe(true);

    const gone = join(root, 'deleted-session', 'data', 'media');
    await expect(writeBodyToTempFile(new Response(MP4), MB, undefined, gone)).rejects.toThrow('no longer exists');
    expect(existsSync(join(root, 'deleted-session'))).toBe(false);
  });

  test('save in a deleted session removes the streamed file and creates nothing', () => {
    const { root } = session();
    const staged = join(root, 'elsewhere.partial');
    writeFileSync(staged, MP4);
    const gone = join(root, 'deleted-session', 'data');
    expect(() => new MediaStore(gone).save({ filePath: staged, mimeType: 'video/mp4' }, { model: 'v', connection: 'c', prompt: 'x' }))
      .toThrow('no longer exists');
    expect(existsSync(staged)).toBe(false);
    expect(existsSync(join(root, 'deleted-session'))).toBe(false);
  });

  test('save sweeps .partial-* files older than 24 h and keeps fresh ones', () => {
    const { root, mediaDir } = session();
    mkdirSync(mediaDir, { recursive: true });
    const stale = join(mediaDir, '.partial-stale');
    const fresh = join(mediaDir, '.partial-fresh');
    writeFileSync(stale, MP4);
    writeFileSync(fresh, MP4);
    const old = (Date.now() - 25 * 60 * 60_000) / 1000;
    utimesSync(stale, old, old);
    const staged = join(mediaDir, '.partial-new');
    writeFileSync(staged, MP4);
    const asset = new MediaStore(join(root, 'data')).save({ filePath: staged, mimeType: 'video/mp4' }, { model: 'v', connection: 'c', prompt: 'x' });
    expect(existsSync(asset.path)).toBe(true);
    expect(partials(mediaDir).sort()).toEqual(['.partial-fresh']);
  });
});
