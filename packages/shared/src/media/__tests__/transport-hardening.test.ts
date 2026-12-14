/**
 * Security review of #31 (P1–P4), on real loopback servers:
 * - P1: bytes are capped as they ARRIVE (Bun buffers at network speed whatever the reader does),
 *   and a consumer slower than the sender fails instead of buffering: 1 GB floods keep memory flat.
 * - P2: keyed provider calls use the pinned node transport too: metadata addresses are refused on
 *   the connection's own origin, and every redirect hop is re-resolved and re-checked.
 * - P3: only bodies with real image/video magic bytes are kept.
 * - P4: metadata addresses carried inside IPv6 forms, Azure WireServer and Oracle metadata.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateImage, generateVideo, provenMediaType, type MediaEndpoint, type VideoPollOptions } from '../client.ts';
import {
  isBlockedAddress, isMetadataAddress, MAX_QUEUED_BYTES, MediaTooLargeError, MediaTooSlowError, pinnedRequest,
  queuedLimitFor, readBodyCapped, safeFetch, writeBodyToTempFile, type HostResolver,
} from '../safe-fetch.ts';

const MB = 1024 * 1024;
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const MP4 = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 9, 9, 9, 9]);
const fast: VideoPollOptions = { initialPollMs: 1, maxPollMs: 1, maxFailureDelayMs: 1, sleep: async () => {} };

const cleanups: Array<() => void> = [];
afterEach(() => { for (const c of cleanups.splice(0)) c(); });

function tempSession(): { root: string; mediaDir: string } {
  const root = mkdtempSync(join(tmpdir(), 'craft-media-hard-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return { root, mediaDir: join(root, 'data', 'media') };
}
const partials = (dir: string) => (existsSync(dir) ? readdirSync(dir).filter(f => f.startsWith('.partial-')) : []);

interface Hit { path: string; method: string; auth?: string }

/** A node:http server (server-side backpressure via 'drain', so its own memory stays flat). */
async function nodeServer(handler: (req: http.IncomingMessage, res: http.ServerResponse, hits: Hit[]) => void) {
  const hits: Hit[] = [];
  const server = http.createServer((req, res) => {
    hits.push({ path: req.url ?? '', method: req.method ?? '', ...(req.headers.authorization && { auth: req.headers.authorization }) });
    handler(req, res, hits);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => { server.closeAllConnections(); server.close(); });
  const port = (server.address() as { port: number }).port;
  return { port, origin: `http://127.0.0.1:${port}`, hits };
}

/** Flood `totalMb` MB of `fill` (after an optional head) with no content-length; reports MB written. */
function flood(res: http.ServerResponse, totalMb: number, report: { sentMb: number }, head?: Uint8Array, type = 'video/mp4') {
  res.writeHead(200, { 'content-type': type });
  if (head) res.write(head);
  const chunk = Buffer.alloc(MB, 7);
  const pump = () => {
    while (report.sentMb < totalMb) {
      report.sentMb++;
      if (!res.write(chunk)) { res.once('drain', pump); return; }
    }
    res.end();
  };
  pump();
}

/** Peak RSS growth while `run` executes. */
/** Peak RSS growth while `run` executes. */
async function peakGrowth<T>(run: () => Promise<T>): Promise<{ result: T | Error; growthMb: number }> {
  Bun.gc(true);
  const base = process.memoryUsage().rss;
  let peak = base;
  const timer = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 2);
  let result: T | Error;
  try { result = await run(); } catch (error) { result = error as Error; }
  clearInterval(timer);
  peak = Math.max(peak, process.memoryUsage().rss);
  return { result, growthMb: (peak - base) / MB };
}

/** Coarse ceiling for a trusted (same-origin) 1 GB flood: twice the 512 MB arrival cap. */
const TRUSTED_FLOOD_RSS_MB = 2 * 512;

/** A reader that consumes slowly (~1 MB per 20 ms) until the stream fails. */
async function slowRead(res: Response): Promise<number> {
  const reader = res.body!.getReader();
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return total;
    total += value.byteLength;
    await Bun.sleep(20);
  }
}

describe('P1: arrival-time caps keep a 1 GB flood from filling memory', () => {
  test('safeFetch image: slow reader, cap 50 MB', async () => {
    const report = { sentMb: 0 };
    const srv = await nodeServer((_req, res) => flood(res, 1024, report, PNG, 'image/png'));
    const { result, growthMb } = await peakGrowth(async () => slowRead(await safeFetch(`${srv.origin}/x.png`, { allowedOrigin: srv.origin, maxBytes: 50 * MB })));
    expect(result).toBeInstanceOf(Error);
    expect(result instanceof MediaTooLargeError || result instanceof MediaTooSlowError).toBe(true);
    expect(growthMb).toBeLessThan(50 + MAX_QUEUED_BYTES / MB + 64);
    await Bun.sleep(200);
    expect(report.sentMb).toBeLessThan(256); // the client closed the socket early; the server stopped
  }, 60_000);

  test('safeFetch video to a temp file: cap 512 MB, memory stays near the queue limit, no file left', async () => {
    const report = { sentMb: 0 };
    const srv = await nodeServer((_req, res) => flood(res, 1024, report, MP4));
    const { mediaDir } = tempSession();
    const { result, growthMb } = await peakGrowth(async () =>
      writeBodyToTempFile(await safeFetch(`${srv.origin}/v.mp4`, { allowedOrigin: srv.origin, maxBytes: 512 * MB }), 512 * MB, undefined, mediaDir));
    expect(result instanceof MediaTooLargeError || result instanceof MediaTooSlowError).toBe(true);
    // Loopback is the trusted origin: up to the 512 MB arrival cap may queue unread. Measured peak RSS is
    // ~1.2-1.7x that (written chunks awaiting GC, Bun's native receive buffers); an uncapped flood is 1.4-2 GB+.
    expect(growthMb).toBeLessThan(TRUSTED_FLOOD_RSS_MB);
    expect(partials(mediaDir)).toEqual([]);
    await Bun.sleep(200);
    expect(report.sentMb).toBeLessThan(1024); // the client closed the socket early; the server stopped
  }, 120_000);

  test('keyed OpenAI /content: the flood is cut off, nothing is left in the media folder', async () => {
    const report = { sentMb: 0 };
    const srv = await nodeServer((req, res) => {
      if (req.url === '/v1/videos' && req.method === 'POST') { req.resume(); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"id":"j1"}'); return; }
      if (req.url === '/v1/videos/j1') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"status":"completed"}'); return; }
      if (req.url === '/v1/videos/j1/content') return flood(res, 1024, report, MP4);
      res.writeHead(404).end();
    });
    const { mediaDir } = tempSession();
    const ep: MediaEndpoint = { baseUrl: `${srv.origin}/v1`, apiKey: 'sk-test', api: { style: 'openai' }, mediaDir };
    const { result, growthMb } = await peakGrowth(() => generateVideo(ep, { id: 'v', role: 'text-to-video' }, { prompt: 'p' }, undefined, undefined, undefined, 60_000, fast));
    expect(result).toBeInstanceOf(Error);
    expect(String((result as Error).message)).toMatch(/too large|faster than it could be stored/i);
    // Loopback is the trusted origin: up to the 512 MB arrival cap may queue unread. Measured peak RSS is
    // ~1.2-1.7x that (written chunks awaiting GC, Bun's native receive buffers); an uncapped flood is 1.4-2 GB+.
    expect(growthMb).toBeLessThan(TRUSTED_FLOOD_RSS_MB);
    expect(partials(mediaDir)).toEqual([]);
    await Bun.sleep(200);
    expect(report.sentMb).toBeLessThan(1024); // the client closed the socket early; the server stopped
  }, 120_000);

  test('a legitimate same-origin video well under the cap still streams through', async () => {
    const report = { sentMb: 0 };
    const srv = await nodeServer((_req, res) => flood(res, 40, report, MP4));
    const { mediaDir } = tempSession();
    const out = await writeBodyToTempFile(await safeFetch(`${srv.origin}/v.mp4`, { allowedOrigin: srv.origin, maxBytes: 512 * MB }), 512 * MB, undefined, mediaDir);
    expect(out.size).toBe(MP4.length + 40 * MB);
    expect(provenMediaType(out.head, 'video')).toBe('video/mp4');
  }, 60_000);
});

describe('unread-bytes limit: the arrival cap (512 MB) on the connection origin, 64 MB elsewhere', () => {
  test('limits by trust', () => {
    expect(queuedLimitFor(true)).toBe(512 * MB);
    expect(queuedLimitFor(false)).toBe(64 * MB);
    expect(MAX_QUEUED_BYTES).toBe(64 * MB);
  });

  test('a trusted local provider sending a ~400 MB video at full speed succeeds (download and keyed /content)', async () => {
    const report = { sentMb: 0 };
    const srv = await nodeServer((req, res) => {
      if (req.url === '/v1/videos' && req.method === 'POST') { req.resume(); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"id":"j1"}'); return; }
      if (req.url === '/v1/videos/j1') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"status":"completed"}'); return; }
      report.sentMb = 0;
      flood(res, 400, report, MP4);
    });
    const { mediaDir } = tempSession();
    const direct = await writeBodyToTempFile(await safeFetch(`${srv.origin}/files/v.mp4`, { allowedOrigin: srv.origin, maxBytes: 512 * MB }), 512 * MB, undefined, mediaDir);
    expect(direct.size).toBe(MP4.length + 400 * MB);
    rmSync(direct.filePath);
    const ep: MediaEndpoint = { baseUrl: `${srv.origin}/v1`, apiKey: 'sk-test', api: { style: 'openai' }, mediaDir };
    const keyed = await generateVideo(ep, { id: 'v', role: 'text-to-video' }, { prompt: 'p' }, undefined, undefined, undefined, 60_000, fast);
    expect(keyed.mimeType).toBe('video/mp4');
    expect(statSync(keyed.filePath!).size).toBe(MP4.length + 400 * MB);
  }, 120_000);

  test('the untrusted 64 MB limit still stops a sender that outpaces the reader', async () => {
    const report = { sentMb: 0 };
    const srv = await nodeServer((_req, res) => flood(res, 1024, report, MP4));
    // Cross-origin hops can't reach loopback, so apply the untrusted limit through the test seam.
    const res = await pinnedRequest(new URL(`${srv.origin}/v.mp4`), { trusted: true, maxBytes: 512 * MB, maxQueuedBytes: queuedLimitFor(false) });
    const { result, growthMb } = await peakGrowth(() => slowRead(res));
    expect(result).toBeInstanceOf(MediaTooSlowError);
    expect((result as Error).message).toContain(String(64 * MB));
    expect(growthMb).toBeLessThan(MAX_QUEUED_BYTES / MB + 96);
  }, 60_000);
});

describe('P2: keyed calls are pinned and re-checked on every hop', () => {
  test('a baseUrl host resolving to a metadata address is refused before connecting (IPv4 and IPv6)', async () => {
    for (const address of ['169.254.169.254', 'fd00:ec2::254']) {
      const srv = await nodeServer((_req, res) => res.end('{}'));
      const resolveHost: HostResolver = async () => [{ address, family: address.includes(':') ? 6 : 4 }];
      const ep: MediaEndpoint = { baseUrl: `http://provider.test:${srv.port}/v1`, apiKey: 'sk-test', api: { style: 'openai' }, resolveHost };
      await expect(generateImage(ep, { id: 'm', role: 'image' }, { prompt: 'p' })).rejects.toThrow(address);
      await expect(generateVideo(ep, { id: 'v', role: 'text-to-video' }, { prompt: 'p' }, undefined, undefined, undefined, 60_000, fast)).rejects.toThrow(address);
      expect(srv.hits).toEqual([]);
    }
  });

  test('a same-origin redirect on a keyed call is re-resolved: rebinding to metadata is blocked, the key never goes there', async () => {
    let redirected = false;
    const srv = await nodeServer((req, res) => {
      if (req.url === '/v1/videos' && req.method === 'POST') { req.resume(); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"id":"j1"}'); return; }
      if (req.url === '/v1/videos/j1') { redirected = true; res.writeHead(302, { location: '/latest/meta-data/iam' }); res.end(); return; }
      res.writeHead(200, { 'content-type': 'image/png' }).end('SECRET');
    });
    // Loopback first (a local provider is allowed), metadata once the redirect was issued (rebinding).
    const resolveHost: HostResolver = async () => [{ address: redirected ? '169.254.169.254' : '127.0.0.1', family: 4 }];
    const ep: MediaEndpoint = { baseUrl: `http://provider.test:${srv.port}/v1`, apiKey: 'sk-test', api: { style: 'openai' }, resolveHost, mediaDir: tempSession().mediaDir };
    const error = await generateVideo(ep, { id: 'v', role: 'text-to-video' }, { prompt: 'p' }, undefined, undefined, undefined, 60_000, fast).then(
      () => { throw new Error('expected a failure'); }, (e: Error) => e);
    expect(error.message).toContain('169.254.169.254');
    expect(srv.hits.map(h => h.path)).not.toContain('/latest/meta-data/iam');
    expect(srv.hits.every(h => h.auth === 'Bearer sk-test')).toBe(true);
  });

  test('the fake-transport path consults an injected resolver for keyed calls too (r5)', async () => {
    const calls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => { calls.push(String(input)); return new Response('{}'); }) as typeof fetch;
    const ep: MediaEndpoint = {
      baseUrl: 'http://provider.test/v1', apiKey: 'sk-test', api: { style: 'openai' }, fetchImpl,
      resolveHost: async () => [{ address: '169.254.169.254', family: 4 }],
    };
    await expect(generateVideo(ep, { id: 'v', role: 'text-to-video' }, { prompt: 'p' }, undefined, undefined, undefined, 60_000, fast)).rejects.toThrow('169.254.169.254');
    expect(calls).toEqual([]);
  });

  test('a keyed request body (FormData multipart and JSON) arrives intact over the node transport', async () => {
    let body = '';
    let type = '';
    const srv = await nodeServer((req, res) => {
      type = req.headers['content-type'] ?? '';
      req.setEncoding('latin1');
      req.on('data', (c: string) => { body += c; });
      req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [{ b64_json: Buffer.from(PNG).toString('base64') }] })); });
    });
    const ep: MediaEndpoint = { baseUrl: `${srv.origin}/v1`, apiKey: 'sk-test', api: { style: 'openai' } };
    const { editImage } = await import('../client.ts');
    const out = await editImage(ep, { id: 'gpt-image', role: 'image-edit' }, { prompt: 'night' }, { bytes: PNG, mimeType: 'image/png' });
    expect(out.mimeType).toBe('image/png');
    expect(type).toStartWith('multipart/form-data; boundary=');
    expect(body).toContain('name="prompt"');
    expect(body).toContain('night');
    await generateImage(ep, { id: 'm', role: 'image' }, { prompt: 'a fox' });
    expect(type).toBe('application/json');
    expect(JSON.parse(body.slice(body.lastIndexOf('{"n"')))).toMatchObject({ prompt: 'a fox', model: 'm' });
  });
});

describe('P3: only real media is kept', () => {
  test('magic bytes, not headers', () => {
    expect(provenMediaType(PNG, 'image')).toBe('image/png');
    expect(provenMediaType(new TextEncoder().encode('GIF89a...'), 'image')).toBe('image/gif');
    expect(provenMediaType(new TextEncoder().encode('GIF8'), 'image')).toBeUndefined();
    expect(provenMediaType(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), 'image')).toBeUndefined();
    expect(provenMediaType(new TextEncoder().encode('<html>secret</html>'), 'image')).toBeUndefined();
    expect(provenMediaType(MP4, 'video')).toBe('video/mp4');
    expect(provenMediaType(MP4, 'image')).toBeUndefined();
    expect(provenMediaType(PNG, 'video')).toBeUndefined();
    expect(provenMediaType(new TextEncoder().encode('{"AccessKeyId":"x"}'), 'video')).toBeUndefined();
  });

  test('HTML as image/png, text via b64 or URL, JSON as video/mp4: rejected without echoing the body; no file left', async () => {
    const srv = await nodeServer((req, res) => {
      const url = req.url ?? '';
      req.resume();
      if (url === '/v1/images/generations') { res.writeHead(200, { 'content-type': 'image/png' }); res.end('<html>SECRET-HTML</html>'); return; }
      if (url === '/v1/images/b64') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [{ b64_json: Buffer.from('SECRET-TEXT').toString('base64') }] })); return; }
      if (url === '/v1/images/url') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ data: [{ url: `http://127.0.0.1:${(req.socket.localPort)}/files/x.png` }] })); return; }
      if (url === '/files/x.png') { res.writeHead(200, { 'content-type': 'image/png' }); res.end('SECRET-FILE'); return; }
      if (url === '/v1/videos' && req.method === 'POST') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"id":"j1"}'); return; }
      if (url === '/v1/videos/j1') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"status":"completed"}'); return; }
      if (url === '/v1/videos/j1/content') { res.writeHead(200, { 'content-type': 'video/mp4' }); res.end('{"AccessKeyId":"SECRET-JSON"}'); return; }
      res.writeHead(404).end();
    });
    const { mediaDir } = tempSession();
    const base: MediaEndpoint = { baseUrl: `${srv.origin}/v1`, apiKey: 'sk-test', api: { style: 'openai' }, mediaDir };
    const failures: string[] = [];
    for (const imageGeneration of ['/images/generations', '/images/b64', '/images/url']) {
      const ep = { ...base, api: { style: 'openai' as const, paths: { imageGeneration } } };
      failures.push(await generateImage(ep, { id: 'm', role: 'image' }, { prompt: 'p' }).then(() => 'saved', (e: Error) => e.message));
    }
    failures.push(await generateVideo(base, { id: 'v', role: 'text-to-video' }, { prompt: 'p' }, undefined, undefined, undefined, 60_000, fast).then(() => 'saved', (e: Error) => e.message));
    for (const message of failures) {
      expect(message).toMatch(/not a supported (image|video) file/);
      expect(message).not.toContain('SECRET');
    }
    expect(partials(mediaDir)).toEqual([]);
  });
});

describe('P4: metadata carried in other address forms', () => {
  test('blocked on the trusted origin and on public hops', () => {
    for (const ip of ['::a9fe:a9fe', '::169.254.169.254', '64:ff9b::a9fe:a9fe', '64:ff9b:1::a9fe:a9fe', '2002:a9fe:a9fe::1', '168.63.129.16', '192.0.0.192', '::ffff:168.63.129.16', '64:ff9b::a83f:8110']) {
      expect([ip, isMetadataAddress(ip), isBlockedAddress(ip)]).toEqual([ip, true, true]);
    }
    // Ordinary private/loopback forms are still allowed on the trusted origin (local providers).
    for (const ip of ['127.0.0.1', '::1', '10.0.0.5', '::ffff:10.0.0.5', '2002:0a00:0005::1']) expect([ip, isMetadataAddress(ip)]).toEqual([ip, false]);
  });
});
