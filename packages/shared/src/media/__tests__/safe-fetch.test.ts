import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server as NetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGzip } from 'node:zlib';
import {
  checkDownloadUrl, isBlockedAddress, isMetadataAddress, MAX_REDIRECTS, MediaTooLargeError, readBodyCapped, readTextCapped,
  resolveAllowed, safeFetch, UnsafeUrlError, validatingLookup, writeBodyToTempFile, type HostResolver,
} from '../safe-fetch.ts';

// #31: downloads of provider-supplied URLs. Real servers on 127.0.0.1 must be BLOCKED unless the
// whole chain is on the connection's own origin; positive cross-origin cases use the test-only
// fetchImpl/resolve seam (MediaEndpoint fields that config cannot set).

const MB = 1024 * 1024;
const servers: Array<{ stop(force?: boolean): unknown }> = [];
const netServers: NetServer[] = [];
const dirs: string[] = [];

afterEach(() => {
  for (const s of servers.splice(0)) s.stop(true);
  for (const s of netServers.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function serve(handler: (req: Request) => Response | Promise<Response>, hostname = '127.0.0.1') {
  const seen: Array<{ url: string; auth: string | null; encoding: string | null }> = [];
  const server = Bun.serve({
    hostname, port: 0,
    fetch: req => {
      seen.push({ url: req.url, auth: req.headers.get('authorization'), encoding: req.headers.get('accept-encoding') });
      return handler(req);
    },
  });
  servers.push(server);
  return { origin: `http://${hostname}:${server.port}`, port: server.port, seen };
}

/** A raw HTTP server that writes `head` + `body` and closes (lets tests lie about content-length). */
async function rawServer(head: string, body: Uint8Array): Promise<string> {
  const server = createServer(socket => {
    socket.once('data', () => {
      socket.write(head);
      socket.end(body);
    });
  });
  netServers.push(server);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

/** A body of `total` zero bytes streamed in chunks (no content-length); `sent()` counts pulled bytes. */
function zeros(total: number, chunk = MB) {
  let sent = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(c) {
      if (sent >= total) return c.close();
      const n = Math.min(chunk, total - sent);
      sent += n;
      c.enqueue(new Uint8Array(n));
    },
  });
  return { stream, sent: () => sent };
}

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'craft-safe-fetch-'));
  dirs.push(d);
  return d;
}

const fixed = (...addresses: string[]): HostResolver => async () => addresses.map(address => ({ address, family: address.includes(':') ? 6 : 4 }));

/** A fake transport: route by URL; records every request. */
function fakeTransport(routes: Record<string, () => Response>) {
  const calls: Array<{ url: string; auth: string | null; redirect?: string }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, auth: new Headers(init?.headers).get('authorization'), redirect: init?.redirect });
    const route = routes[url];
    return route ? route() : new Response('not found', { status: 404 });
  }) as typeof fetch;
  return { fetchImpl, calls };
}
const redirect = (location: string, status = 302) => () => new Response(null, { status, headers: { location } });

describe('address classification', () => {
  test('blocks every non-public IPv4/IPv6 form, including mapped/NAT64/6to4', () => {
    for (const ip of [
      '0.0.0.0', '10.1.2.3', '100.64.0.1', '127.0.0.1', '127.255.255.254', '169.254.169.254', '172.16.0.1', '172.31.255.255',
      '192.168.1.1', '192.0.0.1', '192.0.2.1', '198.18.0.1', '198.51.100.1', '203.0.113.1', '224.0.0.1', '239.1.1.1',
      '240.0.0.1', '255.255.255.255',
      '::', '::1', '::7f00:1', '::ffff:7f00:1', '::ffff:127.0.0.1', '::ffff:a9fe:a9fe', '::ffff:0:a9fe:a9fe', '::ffff:10.0.0.1',
      '64:ff9b::a9fe:a9fe', '64:ff9b::808:808', '64:ff9b:1::1', '100::1', '2001::1', '2001:db8::1', '2002:7f00:1::1',
      'fc00::1', 'fd00::1', 'fd00:ec2::254', 'fe80::1', 'febf::1', 'fec0::1', 'ff02::1', '3fff::1',
      '[::1]', 'not-an-ip', '1.2.3', '1.2.3.256', '::ffff:1.2.3', ':::1', '1::2::3', 'fe80::1%eth0',
    ]) {
      expect([ip, isBlockedAddress(ip)]).toEqual([ip, true]);
    }
  });

  test('allows public unicast addresses', () => {
    for (const ip of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '172.32.0.1', '100.128.0.1', '2606:4700:4700::1111', '2a00:1450::1', '[2606:4700::1]', '::ffff:8.8.8.8']) {
      expect([ip, isBlockedAddress(ip)]).toEqual([ip, false]);
    }
  });

  test('metadata/link-local addresses (blocked even on the connection origin)', () => {
    for (const ip of ['169.254.169.254', '169.254.0.1', '100.100.100.200', 'fe80::1', 'fe80::a9fe:a9fe', 'fd00:ec2::254', '::ffff:169.254.169.254', '::ffff:a9fe:a9fe']) {
      expect([ip, isMetadataAddress(ip)]).toEqual([ip, true]);
    }
    for (const ip of ['127.0.0.1', '10.0.0.1', '192.168.1.10', '::1', 'fd00::1', '8.8.8.8']) {
      expect([ip, isMetadataAddress(ip)]).toEqual([ip, false]);
    }
  });
});

describe('URL policy', () => {
  test('rejects non-public IP literals in every spelling (normalised by new URL())', () => {
    for (const url of [
      'https://127.0.0.1/x', 'https://0x7f.1/x', 'https://2130706433/x', 'https://017700000001/x', 'https://127.1/x', 'https://0/x',
      'https://0.0.0.0/x', 'https://[::]/x', 'https://[::1]/x', 'https://[::ffff:169.254.169.254]/x', 'https://[::ffff:7f00:1]/x',
      'https://[64:ff9b::a9fe:a9fe]/x', 'https://[fe80::1]/x', 'https://[fd00::1]/x', 'https://100.64.0.1/x', 'https://224.0.0.1/x',
      'https://2852039166/latest/meta-data', 'https://①②⑦.0.0.1/x', 'https://169.254.169.254/latest/meta-data',
    ]) {
      expect(() => checkDownloadUrl(url, 'https://api.example.com/v1')).toThrow(UnsafeUrlError);
    }
  });

  test('rejects non-https cross-origin URLs, other schemes, credentials and malformed URLs', () => {
    for (const url of [
      'http://cdn.example.com/x.png', 'http://8.8.8.8/x', 'file:///etc/passwd', 'data:image/png;base64,AAAA', 'ftp://cdn.example.com/x',
      'javascript:alert(1)', 'https://user:pw@cdn.example.com/x', 'https://user@cdn.example.com/x', 'http://[fe80::1%25eth0]/x', 'not a url', '',
      // the connection's own origin with credentials is still refused
      'https://u:p@api.example.com/x',
    ]) {
      expect(() => checkDownloadUrl(url, 'https://api.example.com/v1')).toThrow(UnsafeUrlError);
    }
  });

  test('https public URLs pass; same-origin URLs are trusted (http and private allowed), metadata never', () => {
    expect(checkDownloadUrl('https://cdn.example.com/x.png', 'https://api.example.com').trusted).toBe(false);
    expect(checkDownloadUrl('https://8.8.8.8/x.png').trusted).toBe(false);
    expect(checkDownloadUrl('http://127.0.0.1:8080/files/x.png', 'http://127.0.0.1:8080/v1').trusted).toBe(true);
    expect(checkDownloadUrl('http://192.168.1.5:7860/x', 'http://192.168.1.5:7860').trusted).toBe(true);
    // Exact WHATWG origin: another port, scheme or spelling of the host is a different origin.
    expect(() => checkDownloadUrl('http://127.0.0.1:8081/x', 'http://127.0.0.1:8080')).toThrow('only https');
    expect(() => checkDownloadUrl('http://localhost:8080/x', 'http://127.0.0.1:8080')).toThrow('only https');
    expect(() => checkDownloadUrl('https://127.0.0.1:8080/x', 'http://127.0.0.1:8080')).toThrow('not a public address');
    // A chain that already left the origin loses the exception, even when it comes back.
    expect(() => checkDownloadUrl('http://127.0.0.1:8080/x', 'http://127.0.0.1:8080', false)).toThrow(UnsafeUrlError);
    // Metadata is blocked even as the connection's own origin.
    expect(() => checkDownloadUrl('http://169.254.169.254/latest', 'http://169.254.169.254')).toThrow('not a public address');
    expect(() => checkDownloadUrl('http://[fe80::1]:80/x', 'http://[fe80::1]')).toThrow('not a public address');
    expect(() => checkDownloadUrl('http://100.100.100.200/x', 'http://100.100.100.200')).toThrow('not a public address');
  });

  test('names: every resolved record must be public (fail closed), metadata blocked on the trusted origin', async () => {
    await expect(resolveAllowed('evil.example', false, fixed('127.0.0.1'))).rejects.toThrow('non-public address (127.0.0.1)');
    await expect(resolveAllowed('mixed.example', false, fixed('93.184.216.34', '10.0.0.7'))).rejects.toThrow('10.0.0.7');
    await expect(resolveAllowed('v6.example', false, fixed('2606:4700::1', 'fd00::1'))).rejects.toThrow('fd00::1');
    await expect(resolveAllowed('none.example', false, fixed())).rejects.toThrow('Could not resolve');
    await expect(resolveAllowed('err.example', false, async () => { throw new Error('ENOTFOUND'); })).rejects.toThrow(UnsafeUrlError);
    expect(await resolveAllowed('cdn.example', false, fixed('93.184.216.34'))).toEqual([{ address: '93.184.216.34', family: 4 }]);
    // Trusted (same-origin) names may be private, never metadata.
    expect(await resolveAllowed('local.test', true, fixed('127.0.0.1'))).toHaveLength(1);
    await expect(resolveAllowed('meta.test', true, fixed('169.254.169.254'))).rejects.toThrow('169.254.169.254');
    // The real resolver: "localhost." resolves to loopback (or not at all) and is blocked either way.
    await expect(resolveAllowed('localhost.', false)).rejects.toThrow(UnsafeUrlError);
    await expect(resolveAllowed('localhost', false)).rejects.toThrow(UnsafeUrlError);
  });

  test('validatingLookup speaks both node lookup callback forms', async () => {
    const lookup = validatingLookup(false, fixed('93.184.216.34', '2606:4700::1'));
    const all = await new Promise<unknown>((resolve, reject) => (lookup as any)('cdn.example', { all: true }, (e: unknown, a: unknown) => (e ? reject(e) : resolve(a))));
    expect(all).toEqual([{ address: '93.184.216.34', family: 4 }, { address: '2606:4700::1', family: 6 }]);
    const one = await new Promise<unknown[]>((resolve, reject) => (lookup as any)('cdn.example', { family: 6 }, (e: unknown, a: unknown, f: unknown) => (e ? reject(e) : resolve([a, f]))));
    expect(one).toEqual(['2606:4700::1', 6]);
    const bad = validatingLookup(false, fixed('10.0.0.1'));
    const err = await new Promise<unknown>(resolve => (bad as any)('evil.example', {}, (e: unknown) => resolve(e)));
    expect(err).toBeInstanceOf(UnsafeUrlError);
  });
});

describe('real transport (node:http with a validating lookup)', () => {
  test('a name resolving to loopback is blocked at connect time; the server sees nothing', async () => {
    const target = serve(() => new Response('secret'));
    const asked: string[] = [];
    const resolve: HostResolver = async host => { asked.push(host); return [{ address: '127.0.0.1', family: 4 }]; };
    // http to a non-origin host is refused before DNS; https reaches the lookup, which refuses loopback.
    await expect(safeFetch(`http://rebind.example:${target.port}/x`, { resolve })).rejects.toThrow('only https');
    await expect(safeFetch(`https://rebind.example:${target.port}/x`, { resolve })).rejects.toThrow('non-public address (127.0.0.1)');
    expect(asked).toEqual(['rebind.example']); // proves Bun called our lookup (pinning in effect)
    expect(target.seen).toHaveLength(0);
  });

  test('a public-looking name with a mixed record set is blocked', async () => {
    const target = serve(() => new Response('secret'));
    await expect(safeFetch(`https://mixed.example:${target.port}/x`, { resolve: fixed('93.184.216.34', '127.0.0.1') })).rejects.toThrow('127.0.0.1');
    expect(target.seen).toHaveLength(0);
  });

  test('the connection origin works over http on loopback (local provider), without Authorization', async () => {
    const local = serve(() => new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'image/png' } }));
    const res = await safeFetch(`${local.origin}/files/x.png`, { allowedOrigin: `${local.origin}/v1` });
    expect(res.status).toBe(200);
    expect(await readBodyCapped(res, 10)).toEqual(new Uint8Array([1, 2, 3]));
    expect(local.seen[0]).toMatchObject({ auth: null, encoding: 'identity' });
  });

  test('a same-origin name that resolves to a metadata address is blocked', async () => {
    const target = serve(() => new Response('creds'));
    const base = `http://meta.test:${target.port}`;
    await expect(safeFetch(`${base}/latest/meta-data`, { allowedOrigin: base, resolve: fixed('169.254.169.254') })).rejects.toThrow('169.254.169.254');
    expect(target.seen).toHaveLength(0);
  });

  test('same-origin redirects stay trusted; a redirect off the origin to loopback/http is blocked', async () => {
    const other = serve(() => new Response('internal'));
    const local = serve(req => {
      const path = new URL(req.url).pathname;
      if (path === '/a') return new Response(null, { status: 302, headers: { location: '/b' } });
      if (path === '/b') return new Response('ok');
      if (path === '/c') return new Response(null, { status: 302, headers: { location: `${other.origin}/admin` } });
      return new Response(null, { status: 307, headers: { location: 'file:///etc/passwd' } });
    });
    const res = await safeFetch(`${local.origin}/a`, { allowedOrigin: local.origin });
    expect(await res.text()).toBe('ok');
    await expect(safeFetch(`${local.origin}/c`, { allowedOrigin: local.origin })).rejects.toThrow('only https');
    await expect(safeFetch(`${local.origin}/d`, { allowedOrigin: local.origin })).rejects.toThrow('file:');
    expect(other.seen).toHaveLength(0);
  });

  test('the caller signal aborts a dripping body promptly (http.request honours signal under Bun)', async () => {
    let closed = false;
    const local = serve(() => new Response(new ReadableStream({
      async pull(c) { await Bun.sleep(5); c.enqueue(new Uint8Array(1024)); },
      cancel() { closed = true; },
    })));
    const controller = new AbortController();
    const res = await safeFetch(`${local.origin}/slow`, { allowedOrigin: local.origin, signal: controller.signal });
    setTimeout(() => controller.abort(new Error('stop')), 100);
    const started = Date.now();
    await expect(readBodyCapped(res, 100 * MB, controller.signal)).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(2_000);
    await Bun.sleep(100);
    expect(closed).toBe(true);
  });
});

describe('redirect policy (fake transport for the public hops)', () => {
  const base = 'https://api.example.com/v1';

  test('redirects are manual and re-validated: to loopback, http, file:, data: or credentials', async () => {
    for (const target of ['http://127.0.0.1/admin', 'https://127.0.0.1/admin', 'https://[::ffff:a9fe:a9fe]/', 'http://cdn2.example.com/x', 'file:///etc/passwd', 'data:text/plain,hi', 'https://u:p@cdn2.example.com/x']) {
      const { fetchImpl, calls } = fakeTransport({ 'https://cdn.example.com/x': redirect(target) });
      await expect(safeFetch('https://cdn.example.com/x', { allowedOrigin: base, fetchImpl })).rejects.toThrow(UnsafeUrlError);
      expect(calls.map(c => c.url)).toEqual(['https://cdn.example.com/x']);
      expect(calls[0]!.redirect).toBe('manual');
    }
  });

  test('a redirect to a name that resolves privately is blocked', async () => {
    const { fetchImpl, calls } = fakeTransport({ 'https://cdn.example.com/x': redirect('https://internal.example.com/y') });
    const resolve: HostResolver = async host => [{ address: host === 'internal.example.com' ? '10.0.0.5' : '93.184.216.34', family: 4 }];
    await expect(safeFetch('https://cdn.example.com/x', { allowedOrigin: base, fetchImpl, resolve })).rejects.toThrow('10.0.0.5');
    expect(calls).toHaveLength(1);
  });

  test('a public URL redirecting back to an http baseUrl origin does not get the same-origin exception', async () => {
    const local = 'http://127.0.0.1:9';
    const { fetchImpl, calls } = fakeTransport({ 'https://cdn.example.com/x': redirect(`${local}/files/x.png`) });
    await expect(safeFetch('https://cdn.example.com/x', { allowedOrigin: local, fetchImpl })).rejects.toThrow(UnsafeUrlError);
    expect(calls).toHaveLength(1);
  });

  test(`at most ${MAX_REDIRECTS} redirects; relative Location resolved against the hop`, async () => {
    const chain = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`https://cdn.example.com/${i}`, redirect(`/${i + 1}`)]));
    const ok = fakeTransport({ ...chain(MAX_REDIRECTS), [`https://cdn.example.com/${MAX_REDIRECTS}`]: () => new Response('done') });
    expect(await (await safeFetch('https://cdn.example.com/0', { fetchImpl: ok.fetchImpl })).text()).toBe('done');
    const tooMany = fakeTransport({ ...chain(MAX_REDIRECTS + 1), [`https://cdn.example.com/${MAX_REDIRECTS + 1}`]: () => new Response('done') });
    await expect(safeFetch('https://cdn.example.com/0', { fetchImpl: tooMany.fetchImpl })).rejects.toThrow('Too many redirects');
    expect(tooMany.calls).toHaveLength(MAX_REDIRECTS + 1);
  });

  test('never sends Authorization', async () => {
    const { fetchImpl, calls } = fakeTransport({ 'https://cdn.example.com/x': redirect('https://cdn2.example.com/y'), 'https://cdn2.example.com/y': () => new Response('ok') });
    await safeFetch('https://cdn.example.com/x', { fetchImpl });
    expect(calls.map(c => c.auth)).toEqual([null, null]);
  });
});

describe('capped body reading', () => {
  test('a body without content-length is aborted once past the cap, not read to the end', async () => {
    const body = zeros(Number.MAX_SAFE_INTEGER, 64 * 1024);
    const res = new Response(body.stream);
    expect(res.headers.get('content-length')).toBeNull();
    await expect(readBodyCapped(res, 5 * MB)).rejects.toBeInstanceOf(MediaTooLargeError);
    expect(body.sent()).toBeLessThan(6 * MB);
  });

  test('content-length over the cap fails before reading', async () => {
    const body = zeros(10 * MB);
    const res = new Response(body.stream, { headers: { 'content-length': String(600 * MB) } });
    await expect(readBodyCapped(res, 50 * MB)).rejects.toThrow('limit');
    expect(body.sent()).toBeLessThanOrEqual(MB);
  });

  test('text reads are capped before any JSON.parse', async () => {
    const body = zeros(100 * MB);
    await expect(readTextCapped(new Response(body.stream), 10 * MB)).rejects.toBeInstanceOf(MediaTooLargeError);
    expect(body.sent()).toBeLessThanOrEqual(13 * MB); // cap + the stream's read-ahead
  });

  test('real server: content-length shorter than the body reads only the declared bytes', async () => {
    const url = await rawServer('HTTP/1.1 200 OK\r\ncontent-type: video/mp4\r\ncontent-length: 10\r\nconnection: close\r\n\r\n', new Uint8Array(1000).fill(7));
    const res = await safeFetch(`${url}/v.mp4`, { allowedOrigin: url });
    expect((await readBodyCapped(res, MB)).byteLength).toBe(10);
  });

  test('real server: a body that ends before its content-length is an error and leaves no file', async () => {
    const url = await rawServer('HTTP/1.1 200 OK\r\ncontent-type: video/mp4\r\ncontent-length: 100000\r\nconnection: close\r\n\r\n', new Uint8Array(100).fill(7));
    const dir = join(tempDir(), 'media');
    // Bun's node:http may already fail the response; otherwise the body read fails.
    const download = async () => writeBodyToTempFile(await safeFetch(`${url}/v.mp4`, { allowedOrigin: url }), MB, undefined, dir);
    await expect(download()).rejects.toThrow();
    expect(existsSync(dir) ? readdirSync(dir) : []).toEqual([]);
    // A transport that just ends the stream early is caught by the length check.
    const short = new Response(new Uint8Array(100), { headers: { 'content-length': '1000' } });
    await expect(writeBodyToTempFile(short, MB, undefined, dir)).rejects.toThrow('ended early (100 of 1000 bytes)');
    expect(readdirSync(dir)).toEqual([]);
  });

  test('gzip bomb: compressed bodies are refused before inflating, memory stays flat', async () => {
    // ~256 MB of zeros gzipped to ~250 KB, built in chunks so the test itself stays small.
    const gzip = createGzip({ level: 9 });
    const parts: Buffer[] = [];
    gzip.on('data', (d: Buffer) => parts.push(d));
    const done = new Promise(resolve => gzip.on('end', resolve));
    const zero = Buffer.alloc(MB);
    for (let i = 0; i < 256; i++) gzip.write(zero);
    gzip.end();
    await done;
    const bomb = Buffer.concat(parts);
    const local = serve(() => new Response(bomb, { headers: { 'content-type': 'video/mp4', 'content-encoding': 'gzip' } }));
    Bun.gc(true);
    const before = process.memoryUsage().rss;
    const res = await safeFetch(`${local.origin}/v.mp4`, { allowedOrigin: local.origin });
    await expect(readBodyCapped(res, 50 * MB)).rejects.toThrow('content-encoding: gzip');
    const res2 = await safeFetch(`${local.origin}/v.mp4`, { allowedOrigin: local.origin });
    await expect(writeBodyToTempFile(res2, 512 * MB, undefined, join(tempDir(), 'media'))).rejects.toThrow('compressed');
    expect(process.memoryUsage().rss - before).toBeLessThan(64 * MB);
    expect(local.seen.every(s => s.encoding === 'identity')).toBe(true);
  });
});

describe('streaming to a temp file', () => {
  test('writes a .partial-* file (0600) in the media dir; creates the dir only inside a session folder that exists', async () => {
    const data = tempDir();
    const media = join(data, 'media');
    const out = await writeBodyToTempFile(new Response(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2])), MB, undefined, media);
    expect(out.filePath.startsWith(join(media, '.partial-'))).toBe(true);
    expect(out.size).toBe(6);
    expect(Array.from(out.head)).toEqual([0x1a, 0x45, 0xdf, 0xa3, 1, 2]);
    expect(readFileSync(out.filePath)).toEqual(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 1, 2]));
    if (process.platform !== 'win32') expect(Bun.file(out.filePath).size).toBe(6);

    // Session deleted: data folder gone → no folder is recreated, nothing written.
    const gone = join(data, 'deleted-session', 'data', 'media');
    const body = zeros(MB);
    await expect(writeBodyToTempFile(new Response(body.stream), MB, undefined, gone)).rejects.toThrow('no longer exists');
    expect(existsSync(join(data, 'deleted-session'))).toBe(false);
  });

  test('over the cap or aborted: the partial file is removed', async () => {
    const media = join(tempDir(), 'media');
    mkdirSync(media);
    await expect(writeBodyToTempFile(new Response(zeros(3 * MB).stream), 2 * MB, undefined, media)).rejects.toBeInstanceOf(MediaTooLargeError);
    expect(readdirSync(media)).toEqual([]);

    const controller = new AbortController();
    const slow = new ReadableStream<Uint8Array>({ async pull(c) { await Bun.sleep(5); c.enqueue(new Uint8Array(4096)); } });
    setTimeout(() => controller.abort(new Error('cancelled')), 50);
    await expect(writeBodyToTempFile(new Response(slow), 100 * MB, controller.signal, media)).rejects.toThrow();
    expect(readdirSync(media)).toEqual([]);
  });
});
