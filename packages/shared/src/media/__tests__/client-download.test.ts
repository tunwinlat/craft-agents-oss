import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  editImage, generateImage, generateVideo, MAX_IMAGE_BYTES, MAX_IMAGE_JSON_BYTES, mediaPathOverrideError, type MediaEndpoint,
} from '../client.ts';
import { MediaTooLargeError, UnsafeUrlError, type HostResolver } from '../safe-fetch.ts';
import { discardMediaOutput, MediaStore } from '../store.ts';
import type { MediaApiConfig } from '../types.ts';

// #31 through the public client API: provider-supplied URLs, caps, streaming, the bearer token.

const MB = 1024 * 1024;
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const MP4 = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 9, 9, 9, 9]);
const IMAGE = { id: 'm', role: 'image' as const };
const VIDEO = { id: 'v', role: 'text-to-video' as const };

const servers: Array<{ stop(force?: boolean): unknown }> = [];
const dirs: string[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.stop(true);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'craft-media-dl-'));
  dirs.push(d);
  return d;
}

interface Seen { url: string; method: string; auth: string | null; encoding: string | null }

function serve(handler: (req: Request, url: URL) => Response | Promise<Response>) {
  const seen: Seen[] = [];
  const server = Bun.serve({
    hostname: '127.0.0.1', port: 0,
    fetch: req => {
      seen.push({ url: req.url, method: req.method, auth: req.headers.get('authorization'), encoding: req.headers.get('accept-encoding') });
      return handler(req, new URL(req.url));
    },
  });
  servers.push(server);
  return { origin: `http://127.0.0.1:${server.port}`, port: server.port, seen };
}

/** Fake transport: route by exact URL. */
function fakeEndpoint(routes: Record<string, (init?: RequestInit) => Response>, api: MediaApiConfig = { style: 'openai' }, extra: Partial<MediaEndpoint> = {}) {
  const calls: Array<{ url: string; auth: string | null }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, auth: new Headers(init?.headers).get('authorization') });
    const route = routes[url];
    return route ? route(init) : new Response('not found', { status: 404 });
  }) as typeof fetch;
  const ep: MediaEndpoint = { baseUrl: 'https://api.example.com/v1', apiKey: 'sk-secret', api, fetchImpl, ...extra };
  return { ep, calls };
}

const json = (value: unknown, status = 200) => () => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
const bin = (bytes: Uint8Array, type = 'image/png') => () => new Response(bytes, { headers: { 'content-type': type } });
const urlResult = (url: string) => json({ data: [{ url }] });
const GEN = 'https://api.example.com/v1/images/generations';

describe('image download URLs', () => {
  test('happy paths: b64 JSON, https public URL (no Authorization on the download)', async () => {
    const b64 = fakeEndpoint({ [GEN]: json({ data: [{ b64_json: Buffer.from(PNG).toString('base64') }] }) });
    expect(await generateImage(b64.ep, IMAGE, { prompt: 'p' })).toEqual({ bytes: PNG, mimeType: 'image/png' });

    const viaUrl = fakeEndpoint({ [GEN]: urlResult('https://cdn.example.net/x.png'), 'https://cdn.example.net/x.png': bin(PNG, 'application/octet-stream') },
      undefined, { resolveHost: async () => [{ address: '93.184.216.34', family: 4 }] });
    expect(await generateImage(viaUrl.ep, IMAGE, { prompt: 'p' })).toEqual({ bytes: PNG, mimeType: 'image/png' });
    expect(viaUrl.calls.map(c => c.auth)).toEqual(['Bearer sk-secret', null]);
  });

  test('rejects http, metadata/private literals and odd spellings before any request', async () => {
    for (const url of [
      'http://cdn.example.net/x.png', 'https://169.254.169.254/latest/meta-data/iam', 'https://2852039166/x', 'https://[::ffff:a9fe:a9fe]/x',
      'https://0x7f.1/x', 'https://10.0.0.1/x', 'https://[fd00::1]/x', 'file:///etc/passwd', 'https://u:p@cdn.example.net/x',
    ]) {
      const { ep, calls } = fakeEndpoint({ [GEN]: urlResult(url) });
      await expect(generateImage(ep, IMAGE, { prompt: 'p' })).rejects.toBeInstanceOf(UnsafeUrlError);
      expect(calls).toHaveLength(1);
    }
  });

  test('rejects a hostname that resolves to a private address, and a redirect to one', async () => {
    const resolveHost: HostResolver = async host => [{ address: host === 'cdn.example.net' ? '93.184.216.34' : '192.168.1.1', family: 4 }];
    const named = fakeEndpoint({ [GEN]: urlResult('https://router.example.net/x') }, undefined, { resolveHost });
    await expect(generateImage(named.ep, IMAGE, { prompt: 'p' })).rejects.toThrow('192.168.1.1');
    expect(named.calls).toHaveLength(1);

    const redirected = fakeEndpoint({
      [GEN]: urlResult('https://cdn.example.net/x'),
      'https://cdn.example.net/x': () => new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data' } }),
    }, undefined, { resolveHost });
    await expect(generateImage(redirected.ep, IMAGE, { prompt: 'p' })).rejects.toBeInstanceOf(UnsafeUrlError);
    expect(redirected.calls.map(c => c.url)).toEqual([GEN, 'https://cdn.example.net/x']);
  });

  test('real loopback server named by a public provider is never contacted', async () => {
    const internal = serve(() => new Response(PNG, { headers: { 'content-type': 'image/png' } }));
    const { ep } = fakeEndpoint({ [GEN]: urlResult(`${internal.origin}/admin.png`) });
    await expect(generateImage(ep, IMAGE, { prompt: 'p' })).rejects.toThrow('only https');
    const tls = fakeEndpoint({ [GEN]: urlResult(`https://127.0.0.1:${internal.port}/admin.png`) });
    await expect(generateImage(tls.ep, IMAGE, { prompt: 'p' })).rejects.toThrow('not a public address');
    expect(internal.seen).toHaveLength(0);
  });

  test('same-origin local provider over http works end to end; no Authorization on the download', async () => {
    const abs = serve((_req, url) => url.pathname === '/v1/images/generations'
      ? Response.json({ data: [{ url: `http://127.0.0.1:${url.port}/files/x.png` }] })
      : new Response(PNG, { headers: { 'content-type': 'image/png' } }));
    const ep: MediaEndpoint = { baseUrl: `${abs.origin}/v1`, apiKey: 'sk-local', api: { style: 'openai' } };
    expect(await generateImage(ep, IMAGE, { prompt: 'p' })).toEqual({ bytes: PNG, mimeType: 'image/png' });
    expect(abs.seen.map(s => [new URL(s.url).pathname, s.auth])).toEqual([['/v1/images/generations', 'Bearer sk-local'], ['/files/x.png', null]]);
    expect(abs.seen.every(s => s.encoding === 'identity')).toBe(true);
  });

  test('download timeout still applies when the caller passes a signal', async () => {
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    const requested: number[] = [];
    const spy = spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => { requested.push(ms); return realTimeout(ms >= 5 * 60_000 ? 50 : ms); });
    try {
      const drip = () => new Response(new ReadableStream({ async pull(c) { await Bun.sleep(10); c.enqueue(new Uint8Array(16)); } }), { headers: { 'content-type': 'image/png' } });
      const { ep } = fakeEndpoint({ [GEN]: urlResult('https://cdn.example.net/x.png'), 'https://cdn.example.net/x.png': drip });
      const caller = new AbortController(); // never aborted
      const started = Date.now();
      await expect(generateImage(ep, IMAGE, { prompt: 'p' }, caller.signal)).rejects.toThrow();
      expect(Date.now() - started).toBeLessThan(3_000);
      expect(requested).toContain(5 * 60_000);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('size caps', () => {
  test('image: a binary body over 50 MB without content-length is aborted', async () => {
    let sent = 0;
    const big = () => new Response(new ReadableStream({ pull(c) { sent += MB; c.enqueue(new Uint8Array(MB)); } }), { headers: { 'content-type': 'image/png' } });
    const { ep } = fakeEndpoint({ [GEN]: big });
    await expect(generateImage(ep, IMAGE, { prompt: 'p' })).rejects.toBeInstanceOf(MediaTooLargeError);
    expect(sent).toBeLessThanOrEqual(MAX_IMAGE_BYTES + 3 * MB);
  });

  test('image JSON/base64: an oversized JSON body is refused before parsing, an oversized b64 before decoding', async () => {
    let sent = 0;
    const chunk = new TextEncoder().encode('A'.repeat(MB));
    const huge = () => new Response(new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode('{"data":[{"b64_json":"')); },
      pull(c) { sent += MB; c.enqueue(chunk); },
    }), { headers: { 'content-type': 'application/json' } });
    const { ep } = fakeEndpoint({ [GEN]: huge });
    await expect(generateImage(ep, IMAGE, { prompt: 'p' })).rejects.toBeInstanceOf(MediaTooLargeError);
    expect(sent).toBeLessThanOrEqual(MAX_IMAGE_JSON_BYTES + 3 * MB);

    // Under the JSON cap, but the decoded image would exceed 50 MB.
    const b64 = 'A'.repeat(Math.ceil((MAX_IMAGE_BYTES + MB / 2) / 3) * 4);
    expect(b64.length).toBeLessThan(MAX_IMAGE_JSON_BYTES);
    const near = fakeEndpoint({ [GEN]: json({ data: [{ b64_json: b64 }] }) });
    await expect(generateImage(near.ep, IMAGE, { prompt: 'p' })).rejects.toBeInstanceOf(MediaTooLargeError);
  });

  test('image vs video caps differ: 60 MB fails as an image, streams to disk as a video', async () => {
    const sixty = (type: string) => () => new Response(new ReadableStream({
      start(c) { c.enqueue(MP4); },
      pull(c) { c.enqueue(new Uint8Array(MB)); if (++pulled >= 60) c.close(); },
    }), { headers: { 'content-type': type } });
    let pulled = 0;
    const img = fakeEndpoint({ [GEN]: sixty('image/png') });
    await expect(generateImage(img.ep, IMAGE, { prompt: 'p' })).rejects.toBeInstanceOf(MediaTooLargeError);

    pulled = 0;
    const data = tempDir();
    const mediaDir = join(data, 'media');
    const vid = fakeEndpoint({
      'https://api.example.com/v1/video/queue': json({ queue_id: 'q1', download_url: 'https://cdn.example.net/v.mp4' }),
      'https://api.example.com/v1/video/retrieve': json({ status: 'COMPLETED' }),
      'https://cdn.example.net/v.mp4': sixty('application/octet-stream'),
    }, { style: 'venice' }, { mediaDir });
    const out = await generateVideo(vid.ep, VIDEO, { prompt: 'p' }, undefined, undefined, undefined, 60_000);
    expect(out.bytes).toBeUndefined();
    expect(out.mimeType).toBe('video/mp4');
    expect(out.filePath!.startsWith(join(mediaDir, '.partial-'))).toBe(true);
    expect(statSync(out.filePath!).size).toBe(MP4.length + 60 * MB);
    expect(vid.calls.find(c => c.url === 'https://cdn.example.net/v.mp4')?.auth).toBeNull();

    // MediaStore.save renames it into place (same folder, no copy).
    const asset = new MediaStore(data).save(out, { model: 'v', connection: 'c', prompt: 'a clip' });
    expect(asset.path).toMatch(/media\/video-\d{8}-\d{6}-a-clip\.mp4$/);
    expect(statSync(asset.path).size).toBe(MP4.length + 60 * MB);
    expect(readdirSync(mediaDir).filter(f => f.startsWith('.partial-'))).toEqual([]);
  }, 30_000);

  test('OpenAI video content (keyed call) streams to disk; gzip-encoded content is refused', async () => {
    let polls = 0;
    const provider = serve((req, url) => {
      if (url.pathname === '/v1/videos' && req.method === 'POST') return Response.json({ id: 'vid_1' });
      if (url.pathname === '/v1/videos/vid_1') return Response.json({ id: 'vid_1', status: ++polls >= 1 ? 'completed' : 'queued' });
      if (url.pathname === '/v1/videos/vid_1/content') {
        return req.headers.get('x-gz')
          ? new Response(Bun.gzipSync(new Uint8Array(4 * MB)), { headers: { 'content-type': 'video/mp4', 'content-encoding': 'gzip' } })
          : new Response(MP4, { headers: { 'content-type': 'video/mp4' } });
      }
      return new Response('nf', { status: 404 });
    });
    const data = tempDir();
    const ep: MediaEndpoint = { baseUrl: `${provider.origin}/v1`, apiKey: 'sk-local', api: { style: 'openai' }, mediaDir: join(data, 'media') };
    const out = await generateVideo(ep, VIDEO, { prompt: 'p' }, undefined, undefined, undefined, 60_000);
    expect(out.filePath && readFileSync(out.filePath)).toEqual(Buffer.from(MP4));
    discardMediaOutput(out);
    expect(existsSync(out.filePath!)).toBe(false);
    expect(provider.seen.every(s => s.encoding === 'identity')).toBe(true);

    // The provider compresses despite Accept-Encoding: identity (marked by a test header).
    const withHeader: MediaEndpoint = {
      ...ep, fetchImpl: ((input: string | URL | Request, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        headers.set('x-gz', '1');
        return fetch(input, { ...init, headers });
      }) as typeof fetch,
    };
    await expect(generateVideo(withHeader, VIDEO, { prompt: 'p' }, undefined, undefined, undefined, 60_000)).rejects.toThrow('content-encoding: gzip');
    expect(readdirSync(join(data, 'media')).filter(f => f.startsWith('.partial-'))).toEqual([]);
  }, 30_000);
});

describe('API key and path overrides', () => {
  test('absolute overrides must be on the base URL origin; //, \\ and @ are refused', async () => {
    for (const override of ['https://evil.example/images', 'http://api.example.com/v1/images', '//evil.example/images', '/images\\x', '/v1/@evil/images', 'https://api.example.com:8443/images']) {
      const { ep, calls } = fakeEndpoint({}, { style: 'openai', paths: { imageGeneration: override } });
      await expect(generateImage(ep, IMAGE, { prompt: 'p' })).rejects.toThrow('media API path for imageGeneration');
      expect(calls).toHaveLength(0);
    }
    // Same origin (even with http on an http base URL) and relative paths are fine.
    expect(mediaPathOverrideError('imageGeneration', 'https://api.example.com/v2/images', 'https://api.example.com/v1')).toBeUndefined();
    expect(mediaPathOverrideError('imageGeneration', 'http://localhost:8080/v2/images', 'http://localhost:8080/v1')).toBeUndefined();
    expect(mediaPathOverrideError('imageGeneration', '/image/edit-image', 'http://localhost:8080/v1')).toBeUndefined();
    const ok = fakeEndpoint({ 'https://api.example.com/v2/gen': json({ data: [{ b64_json: Buffer.from(PNG).toString('base64') }] }) },
      { style: 'openai', paths: { imageGeneration: 'https://api.example.com/v2/gen' } });
    expect((await generateImage(ok.ep, IMAGE, { prompt: 'p' })).mimeType).toBe('image/png');
    expect(ok.calls[0]!.auth).toBe('Bearer sk-secret');
  });

  test('a cross-origin redirect from an API call never carries the key, and is policy-checked', async () => {
    const elsewhere = fakeEndpoint({
      'https://api.example.com/v1/image/edit': () => new Response(null, { status: 307, headers: { location: 'https://files.example.net/out.png' } }),
      'https://files.example.net/out.png': bin(PNG),
    }, { style: 'venice' });
    await editImage(elsewhere.ep, { id: 'e', role: 'image-edit' }, { prompt: 'p' }, { bytes: PNG, mimeType: 'image/png' })
      .then(() => { throw new Error('a 307 must not turn a POST into a cross-origin request'); }, err => expect(String(err)).toContain('POST'));

    const get = fakeEndpoint({
      'https://api.example.com/v1/videos': json({ id: 'vid_9' }),
      'https://api.example.com/v1/videos/vid_9': json({ status: 'completed' }),
      'https://api.example.com/v1/videos/vid_9/content': () => new Response(null, { status: 302, headers: { location: 'https://files.example.net/v.mp4' } }),
      'https://files.example.net/v.mp4': bin(MP4, 'video/mp4'),
    }, { style: 'openai' }, { mediaDir: join(tempDir(), 'media') });
    const out = await generateVideo(get.ep, VIDEO, { prompt: 'p' }, undefined, undefined, undefined, 60_000);
    discardMediaOutput(out);
    expect(get.calls.find(c => c.url === 'https://files.example.net/v.mp4')!.auth).toBeNull();
    expect(get.calls.filter(c => c.url.startsWith('https://api.example.com')).every(c => c.auth === 'Bearer sk-secret')).toBe(true);

    const metadata = fakeEndpoint({
      [GEN]: () => new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data/' } }),
    });
    // 302 on POST becomes a GET to another origin, which goes through the download policy.
    await expect(generateImage(metadata.ep, IMAGE, { prompt: 'p' })).rejects.toBeInstanceOf(UnsafeUrlError);
    expect(metadata.calls).toHaveLength(1);
  }, 30_000);

  test('an unknown style fails with a clear error instead of crashing', async () => {
    const { ep } = fakeEndpoint({}, { style: 'foo' as never });
    await expect(generateImage(ep, IMAGE, { prompt: 'p' })).rejects.toThrow('Unknown media API style "foo"');
  });
});

describe('MediaStore with streamed outputs', () => {
  test('copies across filesystems (EXDEV) and removes the temp file', () => {
    const shm = '/dev/shm';
    if (!existsSync(shm) || statSync(shm).dev === statSync(tmpdir()).dev) return; // needs two filesystems
    const src = mkdtempSync(join(shm, 'craft-media-exdev-'));
    dirs.push(src);
    const file = join(src, '.partial-x');
    writeFileSync(file, MP4);
    const data = tempDir();
    const asset = new MediaStore(data).save({ filePath: file, mimeType: 'video/mp4' }, { model: 'v', connection: 'c', prompt: 'x' });
    expect(readFileSync(asset.path)).toEqual(Buffer.from(MP4));
    expect(existsSync(file)).toBe(false);
  });

  test('an output with neither bytes nor a file is refused; discardMediaOutput is idempotent', () => {
    const data = tempDir();
    expect(() => new MediaStore(data).save({ mimeType: 'image/png' }, { model: 'm', connection: 'c', prompt: 'x' })).toThrow('no media');
    const media = join(data, 'media');
    mkdirSync(media, { recursive: true });
    const file = join(media, '.partial-y');
    writeFileSync(file, MP4);
    discardMediaOutput({ filePath: file, mimeType: 'video/mp4' });
    discardMediaOutput({ filePath: file, mimeType: 'video/mp4' });
    expect(existsSync(file)).toBe(false);
  });
});
