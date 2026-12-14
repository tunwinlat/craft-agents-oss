/**
 * Safe fetching of provider-supplied media URLs (#31).
 *
 * A provider's JSON can name any URL to download (image `data[0].url`, Venice `download_url`,
 * an HTTP redirect). Those URLs are untrusted:
 * - While every hop so far is on the connection's own origin (exact WHATWG origin of the base
 *   URL), http and private addresses are allowed (the user configured that origin, e.g. a local
 *   provider), but link-local and cloud metadata addresses are still blocked.
 * - Anything else must be `https:` and connect only to public addresses: loopback, private,
 *   link-local, CGNAT, ULA, multicast, reserved, NAT64/6to4/Teredo and IPv4-mapped forms are
 *   rejected, both as IP literals (checked before connecting) and after DNS resolution (every
 *   record must pass, fail closed).
 * - No credentials in URLs, no Authorization header, redirects followed by hand with each hop
 *   re-validated, at most MAX_REDIRECTS hops.
 *
 * DNS rebinding: the transport is node:http(s) with `agent: false` and a validating `lookup`, so
 * the addresses checked are exactly the ones the socket connects to. Bun 1.3.14 and Node both
 * honour a per-request `lookup` (Bun ignores it on fetch() and on an Agent); hostname-based TLS
 * verification is unchanged. node:http(s) never decompresses and never follows redirects.
 * Tests inject `fetchImpl` (a fake transport, never set in production) and optionally `resolve`:
 * the URL and IP-literal checks still apply, and an injected resolver's addresses are checked
 * before the request (no real DNS for a fake transport).
 *
 * Bodies: only identity encoding (a gzip bomb would inflate ahead of any counter), a streaming
 * byte counter that aborts past the cap whether or not content-length is present, and a body
 * shorter than its content-length is an error. Read into memory (readBodyCapped) or into a
 * `.partial-*` temp file (writeBodyToTempFile) that is removed on any failure.
 */

import { lookup as dnsLookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { existsSync, unlinkSync } from 'node:fs';
import { mkdir, open, unlink, type FileHandle } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { MediaOutput } from './types.ts';

export const MAX_REDIRECTS = 5;

export interface ResolvedAddress { address: string; family: number }
/** Resolve a hostname to every A/AAAA address. */
export type HostResolver = (hostname: string) => Promise<ResolvedAddress[]>;

export interface SafeFetchOptions {
  /** Origin (or any URL on it) the user configured, e.g. the connection's base URL. Same-origin URLs skip the address policy. */
  allowedOrigin?: string;
  signal?: AbortSignal;
  maxRedirects?: number;
  /** Fake transport for tests. Called with `redirect: 'manual'` and no Authorization header. */
  fetchImpl?: typeof fetch;
  /** Resolver override (tests). The default is dns.lookup with all addresses. */
  resolve?: HostResolver;
  /** Whether the hops before this URL were all on `allowedOrigin` (default true). */
  trusted?: boolean;
  /** Bytes the final response may deliver, counted as they arrive (default DEFAULT_MAX_RESPONSE_BYTES). */
  maxBytes?: number;
}

/** A URL or address rejected by the download policy. */
export class UnsafeUrlError extends Error {
  readonly code = 'EUNSAFEURL';
  constructor(message: string) {
    super(message);
    this.name = 'UnsafeUrlError';
  }
}

/** A body larger than its cap. */
export class MediaTooLargeError extends Error {
  readonly code = 'EMEDIATOOLARGE';
  constructor(readonly limit: number, readonly size?: number) {
    super(`Media is too large (${size !== undefined ? `${size} bytes, ` : 'over '}limit ${limit} bytes).`);
    this.name = 'MediaTooLargeError';
  }
}

// ---------------------------------------------------------------------------------------------
// Address classification

type Range = [base: number, bits: number];
const v4 = (a: number, b: number, c: number, d: number) => ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;

/** IPv4 ranges that are never a public download host. */
const BLOCKED_V4: Range[] = [
  [v4(0, 0, 0, 0), 8], // "this network", incl. 0.0.0.0
  [v4(10, 0, 0, 0), 8], // private
  [v4(100, 64, 0, 0), 10], // CGNAT
  [v4(127, 0, 0, 0), 8], // loopback
  [v4(169, 254, 0, 0), 16], // link-local, cloud metadata
  [v4(172, 16, 0, 0), 12], // private
  [v4(192, 0, 0, 0), 24], // IETF protocol assignments
  [v4(192, 0, 2, 0), 24], // TEST-NET-1
  [v4(192, 88, 99, 0), 24], // 6to4 relay anycast
  [v4(192, 168, 0, 0), 16], // private
  [v4(198, 18, 0, 0), 15], // benchmarking
  [v4(198, 51, 100, 0), 24], // TEST-NET-2
  [v4(203, 0, 113, 0), 24], // TEST-NET-3
  [v4(224, 0, 0, 0), 4], // multicast
  [v4(240, 0, 0, 0), 4], // reserved, incl. broadcast 255.255.255.255
];

function parseV4(ip: string): number | undefined {
  const parts = ip.split('.');
  if (parts.length !== 4 || !parts.every(p => /^\d{1,3}$/.test(p) && Number(p) <= 255)) return undefined;
  return v4(Number(parts[0]), Number(parts[1]), Number(parts[2]), Number(parts[3]));
}

function blockedV4(n: number): boolean {
  return BLOCKED_V4.some(([base, bits]) => (n >>> (32 - bits)) === (base >>> (32 - bits)));
}

/** Eight 16-bit groups, or undefined when not a valid IPv6 address. */
function parseV6(ip: string): number[] | undefined {
  let s = ip.toLowerCase();
  if (s.includes('%')) return undefined; // zone IDs are never a public download host
  let tail: number[] = [];
  const lastColon = s.lastIndexOf(':');
  if (lastColon < 0) return undefined;
  if (s.slice(lastColon + 1).includes('.')) {
    // Trailing dotted IPv4 (e.g. ::ffff:1.2.3.4) supplies the last two groups.
    const n = parseV4(s.slice(lastColon + 1));
    if (n === undefined) return undefined;
    tail = [n >>> 16, n & 0xffff];
    s = s.slice(0, lastColon + 1);
    if (!s.endsWith('::')) s = s.slice(0, -1);
  }
  const halves = s.split('::');
  if (halves.length > 2) return undefined;
  const group = (part: string) => (part ? part.split(':') : []);
  const head = group(halves[0]!);
  const rest = halves.length === 2 ? group(halves[1]!) : [];
  if (![...head, ...rest].every(g => /^[0-9a-f]{1,4}$/.test(g))) return undefined;
  const known = head.length + rest.length + tail.length;
  if (halves.length === 1 ? known !== 8 : known > 7) return undefined;
  const zeros = new Array(8 - known).fill(0);
  return [...head.map(g => parseInt(g, 16)), ...zeros, ...rest.map(g => parseInt(g, 16)), ...tail];
}

/** The IPv4 address carried by an IPv4-mapped (::ffff:a.b.c.d) or SIIT (::ffff:0:a.b.c.d) address. */
function mappedV4(g: number[]): number | undefined {
  const zero = (from: number, to: number) => g.slice(from, to).every(x => x === 0);
  if ((zero(0, 5) && g[5] === 0xffff) || (zero(0, 4) && g[4] === 0xffff && g[5] === 0)) return ((g[6]! << 16) | g[7]!) >>> 0;
  return undefined;
}

function blockedV6(g: number[]): boolean {
  const mapped = mappedV4(g);
  if (mapped !== undefined) return blockedV4(mapped) || inV4(mapped, METADATA_V4);
  // Only global unicast 2000::/3 is acceptable. This drops ::, ::1, IPv4-compatible ::/96,
  // NAT64 64:ff9b::/96 and 64:ff9b:1::/48, discard 100::/64, ULA fc00::/7, link-local fe80::/10,
  // site-local fec0::/10, multicast ff00::/8 and the rest of the reserved space.
  if ((g[0]! & 0xe000) !== 0x2000) return true;
  if (g[0] === 0x2001 && g[1]! < 0x200) return true; // 2001::/23 IETF assignments, incl. Teredo 2001::/32
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // documentation
  if (g[0] === 0x2002) return true; // 6to4 (embeds an arbitrary IPv4 address)
  if (g[0] === 0x3fff && g[1]! < 0x1000) return true; // documentation 3fff::/20
  return false;
}

/** Whether an IP address (v4 or v6, brackets allowed) is not a public unicast address. Non-IPs are blocked. */
export function isBlockedAddress(address: string): boolean {
  const ip = address.replace(/^\[|\]$/g, '');
  const n4 = parseV4(ip);
  if (n4 !== undefined) return blockedV4(n4) || inV4(n4, METADATA_V4); // incl. public-range metadata (Azure WireServer)
  const g6 = parseV6(ip);
  return g6 ? blockedV6(g6) : true;
}

/**
 * Link-local and cloud metadata IPv4: 169.254/16 (AWS/GCP/Azure IMDS), 100.100.100.200 (Alibaba),
 * 168.63.129.16 (Azure WireServer), 192.0.0.192 (Oracle Cloud).
 */
const METADATA_V4: Range[] = [
  [v4(169, 254, 0, 0), 16], [v4(100, 100, 100, 200), 32], [v4(168, 63, 129, 16), 32], [v4(192, 0, 0, 192), 32],
];
const inV4 = (n: number, ranges: Range[]) => ranges.some(([base, bits]) => (n >>> (32 - bits)) === (base >>> (32 - bits)));

/**
 * The IPv4 address an IPv6 address carries, in any form a network may translate to IPv4:
 * mapped/SIIT, IPv4-compatible (::a.b.c.d), NAT64 (64:ff9b::/96, 64:ff9b:1::/48) and 6to4 (2002::/16).
 */
function embeddedV4(g: number[]): number | undefined {
  const mapped = mappedV4(g);
  if (mapped !== undefined) return mapped;
  const zero = (from: number, to: number) => g.slice(from, to).every(x => x === 0);
  const last32 = ((g[6]! << 16) | g[7]!) >>> 0;
  if (zero(0, 6) && last32 > 1) return last32; // IPv4-compatible (not :: or ::1)
  if (g[0] === 0x64 && g[1] === 0xff9b) return last32; // NAT64 (well-known and local-use prefixes)
  if (g[0] === 0x2002) return ((g[1]! << 16) | g[2]!) >>> 0; // 6to4
  return undefined;
}

/**
 * Link-local and cloud metadata addresses (see METADATA_V4, fe80::/10, fd00:ec2::254), also when
 * carried inside an IPv6 address. Blocked even on the connection's own origin. Non-IPs are blocked.
 */
export function isMetadataAddress(address: string): boolean {
  const ip = address.replace(/^\[|\]$/g, '');
  const n4 = parseV4(ip);
  if (n4 !== undefined) return inV4(n4, METADATA_V4);
  const g = parseV6(ip);
  if (!g) return true;
  const carried = embeddedV4(g);
  if (carried !== undefined && inV4(carried, METADATA_V4)) return true;
  if ((g[0]! & 0xffc0) === 0xfe80) return true;
  return g.join(':') === [0xfd00, 0xec2, 0, 0, 0, 0, 0, 0x254].join(':');
}

/** Which addresses a hop may connect to: `trusted` = every hop so far is on the connection's origin. */
function addressBlocked(address: string, trusted: boolean): boolean {
  return trusted ? isMetadataAddress(address) : isBlockedAddress(address);
}

// ---------------------------------------------------------------------------------------------
// URL policy

function originOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try { return new URL(url).origin; } catch { return undefined; }
}

/** Whether `url` has exactly the same WHATWG origin (scheme, host, port) as `base`. */
export function isSameOrigin(url: string | URL, base: string | undefined): boolean {
  const a = originOf(String(url));
  return !!a && a !== 'null' && a === originOf(base);
}

/** Hostname without IPv6 brackets (net.isIP needs them stripped). */
function bareHost(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, '');
}

function shown(url: URL): string {
  return `${url.protocol}//${url.host}`;
}

/**
 * Check one hop's URL before connecting. `trusted` means this hop and every earlier one are on
 * the connection's own origin: then http and private addresses are fine (local providers), but
 * metadata addresses are still blocked. Otherwise only https to public addresses is allowed.
 * IP-literal hosts are checked here because they never reach the DNS lookup. Throws UnsafeUrlError.
 */
export function checkDownloadUrl(raw: string | URL, allowedOrigin?: string, trustedSoFar = true): { url: URL; trusted: boolean } {
  let url: URL;
  try { url = new URL(String(raw)); } catch { throw new UnsafeUrlError('The provider returned an invalid download URL.'); }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new UnsafeUrlError(`Refusing to connect to a ${url.protocol} URL.`);
  }
  if (url.username || url.password) throw new UnsafeUrlError(`Refusing to connect to a URL with credentials (${shown(url)}).`);
  const trusted = trustedSoFar && isSameOrigin(url, allowedOrigin);
  if (!trusted && url.protocol !== 'https:') {
    throw new UnsafeUrlError(`Refusing to connect to ${shown(url)}: only https URLs (or the connection's own origin) are allowed.`);
  }
  const host = bareHost(url);
  if (!host) throw new UnsafeUrlError('The provider returned a download URL without a host.');
  if (isIP(host) && addressBlocked(host, trusted)) {
    throw new UnsafeUrlError(`Refusing to connect to ${shown(url)}: not a public address.`);
  }
  return { url, trusted };
}

export const defaultResolver: HostResolver = async hostname =>
  (await dnsLookup(hostname, { all: true, verbatim: true })).map(a => ({ address: a.address, family: a.family }));

/** Resolve `hostname` and require every address to pass (fail closed if any record is bad). */
export async function resolveAllowed(hostname: string, trusted: boolean, resolve: HostResolver = defaultResolver): Promise<ResolvedAddress[]> {
  if (isIP(hostname)) {
    if (addressBlocked(hostname, trusted)) throw new UnsafeUrlError(`Refusing to connect to ${hostname}: not a public address.`);
    return [{ address: hostname, family: isIP(hostname) }];
  }
  let addresses: ResolvedAddress[];
  try {
    addresses = await resolve(hostname);
  } catch (error) {
    throw new UnsafeUrlError(`Could not resolve ${hostname}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!addresses.length) throw new UnsafeUrlError(`Could not resolve ${hostname}.`);
  const bad = addresses.find(a => addressBlocked(a.address, trusted));
  if (bad) throw new UnsafeUrlError(`Refusing to connect to ${hostname}: it resolves to a non-public address (${bad.address}).`);
  return addresses;
}

/** A node `lookup` that only hands allowed addresses to the socket (connect-time DNS pinning). */
export function validatingLookup(trusted: boolean, resolve: HostResolver = defaultResolver): LookupFunction {
  return ((hostname: string, options: unknown, callback?: (...args: unknown[]) => void) => {
    if (typeof options === 'function') { callback = options as typeof callback; options = {}; }
    const opts = (typeof options === 'object' && options ? options : { family: options }) as { family?: number | string; all?: boolean };
    const family = opts.family === 'IPv4' ? 4 : opts.family === 'IPv6' ? 6 : Number(opts.family) || 0;
    resolveAllowed(hostname, trusted, resolve).then(all => {
      const addresses = family ? all.filter(a => a.family === family) : all;
      if (!addresses.length) throw new UnsafeUrlError(`Could not resolve ${hostname} (IPv${family}).`);
      if (opts.all) callback!(null, addresses);
      else callback!(null, addresses[0]!.address, addresses[0]!.family);
    }).catch(error => callback!(error));
  }) as LookupFunction;
}

// ---------------------------------------------------------------------------------------------
// Transport

const NULL_BODY_STATUS = new Set([101, 103, 204, 205, 304]);

/** Most bytes any response may deliver (the video cap); callers pass smaller caps where they apply. */
export const DEFAULT_MAX_RESPONSE_BYTES = 512 * 1024 * 1024;
/**
 * Most bytes that may sit received but unread. Bun's HTTP client buffers at network speed: neither
 * `res.pause()` nor `res.socket.pause()` pushes back on the sender, so a consumer slower than the
 * sender must fail rather than buffer without bound. Untrusted (cross-origin) downloads: 64 MB.
 */
export const MAX_QUEUED_BYTES = 64 * 1024 * 1024;
/**
 * The same limit for the connection's own origin (trusted hops and keyed calls): the video arrival
 * cap, i.e. no separate unread limit. Under Bun, async file writes do not apply backpressure to the
 * socket (Bun keeps reading during every `await write()`, and pausing does not push back either), so
 * a local provider on loopback or 2.5 GbE+ queues nearly the whole video however fast the disk is;
 * any smaller limit made such videos fail. Trusted origins are user-configured and were buffered in
 * full before #31; memory stays bounded by the arrival cap (DEFAULT_MAX_RESPONSE_BYTES).
 */
export const MAX_QUEUED_BYTES_TRUSTED = 512 * 1024 * 1024;

/** The unread-bytes limit for a hop. */
export function queuedLimitFor(trusted: boolean): number {
  return trusted ? MAX_QUEUED_BYTES_TRUSTED : MAX_QUEUED_BYTES;
}

/** The sender outpaced the consumer by more than the unread-bytes limit. */
export class MediaTooSlowError extends Error {
  readonly code = 'EMEDIATOOSLOW';
  constructor(limit = MAX_QUEUED_BYTES) {
    super(`The download arrived faster than it could be stored (over ${limit} bytes queued); stopped.`);
    this.name = 'MediaTooSlowError';
  }
}

export interface PinnedRequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: Uint8Array;
  /** Every hop so far is on the connection's origin: private addresses allowed, metadata never. */
  trusted: boolean;
  signal?: AbortSignal;
  resolve?: HostResolver;
  /** Bytes accepted as they ARRIVE, whatever the consumer does (default DEFAULT_MAX_RESPONSE_BYTES). */
  maxBytes?: number;
  /** Unread-bytes limit; default queuedLimitFor(trusted). Test seam: config cannot set it. */
  maxQueuedBytes?: number;
}

/**
 * A response body that counts bytes as they arrive: past `maxBytes`, or with more than
 * `maxQueued` received but unread, the socket is destroyed and the stream errors.
 */
function arrivalCappedBody(res: http.IncomingMessage, maxBytes: number, maxQueued: number): ReadableStream<Uint8Array> {
  let arrived = 0;
  let settled = false;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const fail = (error: unknown) => {
        if (settled) return;
        settled = true;
        controller.error(error);
        res.destroy();
      };
      res.on('data', (chunk: Uint8Array) => {
        if (settled) return;
        arrived += chunk.byteLength;
        if (arrived > maxBytes) return fail(new MediaTooLargeError(maxBytes));
        if ((controller.desiredSize ?? 0) < -maxQueued) return fail(new MediaTooSlowError(maxQueued));
        controller.enqueue(chunk);
      });
      res.on('end', () => {
        if (settled) return;
        settled = true;
        controller.close();
      });
      res.on('error', fail);
      res.on('aborted', () => fail(new Error('The connection closed before the body was complete.')));
      res.on('close', () => fail(new Error('The connection closed before the body was complete.')));
    },
    cancel() {
      settled = true;
      res.destroy();
    },
  }, new ByteLengthQueuingStrategy({ highWaterMark: 0 }));
}

/**
 * One request over node:http(s): no connection reuse, no decompression, no redirects, and the
 * socket only connects to addresses the validating lookup allowed (connect-time pinning). Used for
 * provider-supplied downloads and for the keyed provider API calls alike.
 */
export function pinnedRequest(url: URL, o: PinnedRequestOptions): Promise<Response> {
  return new Promise((resolvePromise, reject) => {
    const mod = url.protocol === 'https:' ? https : http;
    const req = mod.request(url, {
      method: o.method ?? 'GET',
      agent: false,
      headers: {
        accept: '*/*',
        ...o.headers,
        'accept-encoding': 'identity',
        ...(o.body && { 'content-length': String(o.body.byteLength) }),
      },
      lookup: validatingLookup(o.trusted, o.resolve),
      ...(o.signal && { signal: o.signal }),
    }, res => {
      const headers = new Headers();
      for (const [name, value] of Object.entries(res.headers)) {
        if (value === undefined) continue;
        for (const v of Array.isArray(value) ? value : [value]) headers.append(name, v);
      }
      const status = res.statusCode ?? 0;
      if (NULL_BODY_STATUS.has(status) || o.method === 'HEAD') {
        res.resume();
        resolvePromise(new Response(null, { status, headers }));
        return;
      }
      try {
        resolvePromise(new Response(arrivalCappedBody(res, o.maxBytes ?? DEFAULT_MAX_RESPONSE_BYTES, o.maxQueuedBytes ?? queuedLimitFor(o.trusted)), { status, statusText: res.statusMessage, headers }));
      } catch (error) {
        res.destroy();
        reject(error);
      }
    });
    req.on('error', reject);
    req.end(o.body);
  });
}

async function hop(url: URL, trusted: boolean, opts: SafeFetchOptions): Promise<Response> {
  if (opts.fetchImpl) {
    // A fake transport connects nowhere, so real DNS is meaningless: check an injected resolver only.
    if (opts.resolve) await resolveAllowed(bareHost(url), trusted, opts.resolve);
    return opts.fetchImpl(url.href, {
      method: 'GET', redirect: 'manual', headers: { 'accept-encoding': 'identity' }, ...(opts.signal && { signal: opts.signal }),
    });
  }
  return pinnedRequest(url, { trusted, signal: opts.signal, resolve: opts.resolve, maxBytes: opts.maxBytes });
}

/** Discard a response body we are not going to read. */
export async function discardBody(res: Response): Promise<void> {
  try { await res.body?.cancel(); } catch { /* already closed */ }
}

/**
 * GET a provider-supplied URL under the download policy: no Authorization, manual redirects
 * (each hop re-validated, at most `maxRedirects`), https to public addresses only unless every
 * hop so far is on `allowedOrigin`. Returns the final response (any status); the caller reads or
 * discards the body.
 */
export async function safeFetch(raw: string | URL, opts: SafeFetchOptions = {}): Promise<Response> {
  const max = opts.maxRedirects ?? MAX_REDIRECTS;
  let current = String(raw);
  let trustedSoFar = opts.trusted ?? true;
  for (let hops = 0; ; hops++) {
    opts.signal?.throwIfAborted();
    const { url, trusted } = checkDownloadUrl(current, opts.allowedOrigin, trustedSoFar);
    trustedSoFar = trusted;
    const res = await hop(url, trusted, opts);
    const location = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
    if (!location) return res;
    await discardBody(res);
    if (hops >= max) throw new UnsafeUrlError(`Too many redirects (more than ${max}) while downloading media.`);
    try { current = new URL(location, url).href; } catch { throw new UnsafeUrlError('The download redirected to an invalid URL.'); }
  }
}

// ---------------------------------------------------------------------------------------------
// Capped body reading

function declaredLength(res: Response): number | undefined {
  const raw = res.headers.get('content-length');
  const n = raw === null ? NaN : Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

/** Only identity bodies: a compressed body would be inflated before (and past) the byte counter. */
function assertIdentityEncoding(res: Response): void {
  const encoding = res.headers.get('content-encoding')?.trim().toLowerCase();
  if (encoding && encoding !== 'identity') {
    throw new UnsafeUrlError(`The provider sent a compressed body (content-encoding: ${encoding.slice(0, 40)}); only uncompressed media is accepted.`);
  }
}

/**
 * Stream a body chunk by chunk, aborting once more than `maxBytes` arrive (whether or not
 * content-length is present) or when `signal` aborts.
 */
async function streamBody(res: Response, maxBytes: number, signal: AbortSignal | undefined, onChunk: (chunk: Uint8Array) => void | Promise<void>): Promise<number> {
  const declared = declaredLength(res);
  try {
    assertIdentityEncoding(res);
    if (declared !== undefined && declared > maxBytes) throw new MediaTooLargeError(maxBytes, declared);
    signal?.throwIfAborted();
  } catch (error) {
    await discardBody(res);
    throw error;
  }
  if (!res.body) return 0;
  const reader = res.body.getReader();
  const onAbort = () => { reader.cancel(signal?.reason).catch(() => {}); };
  signal?.addEventListener('abort', onAbort, { once: true });
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) {
        if (declared !== undefined && total !== declared) throw new Error(`The download ended early (${total} of ${declared} bytes).`);
        return total;
      }
      total += value.byteLength;
      if (total > maxBytes) throw new MediaTooLargeError(maxBytes);
      await onChunk(value);
    }
  } catch (error) {
    reader.cancel(error).catch(() => {});
    throw error;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
}

/** Read a whole body into memory, capped. */
export async function readBodyCapped(res: Response, maxBytes: number, signal?: AbortSignal): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  const total = await streamBody(res, maxBytes, signal, chunk => { chunks.push(chunk); });
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) { out.set(c, offset); offset += c.byteLength; }
  return out;
}

/**
 * The first `maxBytes` of a body as UTF-8 text (e.g. an error message); the rest is not read.
 * Never throws for size; still refuses compressed bodies.
 */
export async function readTextPrefix(res: Response, maxBytes: number, signal?: AbortSignal): Promise<string> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  const enough = new Error('enough');
  try {
    await streamBody(res, Number.MAX_SAFE_INTEGER, signal, chunk => {
      const take = chunk.subarray(0, maxBytes - total);
      chunks.push(take);
      total += take.byteLength;
      if (total >= maxBytes) throw enough;
    });
  } catch (error) {
    if (error !== enough) throw error;
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/** Read a body as UTF-8 text, capped (e.g. JSON with base64 images) — before any JSON.parse. */
export async function readTextCapped(res: Response, maxBytes: number, signal?: AbortSignal): Promise<string> {
  return new TextDecoder().decode(await readBodyCapped(res, maxBytes, signal));
}

/** Remove the temp file of an output that will not be saved (e.g. the task was cancelled). Idempotent. */
export function discardMediaOutput(output: MediaOutput | undefined): void {
  if (!output?.filePath) return;
  try { unlinkSync(output.filePath); } catch { /* already gone */ }
}

/** Name prefix of streamed outputs still being written (MediaStore ignores them). */
export const PARTIAL_PREFIX = '.partial-';

/**
 * Create the temp file for a streamed output. With `dir` (the session's `<session>/data/media`) it
 * is `<dir>/.partial-<random>`, so the final rename stays on one filesystem; like MediaStore.save,
 * `dir` is created only inside a session folder that still exists (never the folder chain of a
 * deleted session). Without `dir`, os.tmpdir() is used.
 */
async function createPartialFile(dir: string | undefined): Promise<{ filePath: string; file: FileHandle }> {
  let base = tmpdir();
  if (dir) {
    if (!existsSync(dirname(dirname(dir)))) throw new Error('This session no longer exists; the result was not saved.');
    await mkdir(dir, { recursive: true });
    base = dir;
  }
  const filePath = join(base, `${PARTIAL_PREFIX}${randomUUID()}`);
  return { filePath, file: await open(filePath, 'wx', 0o600) };
}

/**
 * Stream a body into a new temp file (`wx`, mode 0600), capped. Returns the path and the first
 * bytes (for type sniffing). The file is removed on any error, abort or early close.
 */
export async function writeBodyToTempFile(
  res: Response, maxBytes: number, signal?: AbortSignal, dir?: string,
): Promise<{ filePath: string; head: Uint8Array; size: number }> {
  let created: { filePath: string; file: FileHandle };
  try {
    created = await createPartialFile(dir);
  } catch (error) {
    await discardBody(res);
    throw error;
  }
  const { filePath, file } = created;
  const head = new Uint8Array(16);
  let headLength = 0;
  try {
    const size = await streamBody(res, maxBytes, signal, async chunk => {
      if (headLength < head.length) {
        const take = chunk.subarray(0, head.length - headLength);
        head.set(take, headLength);
        headLength += take.byteLength;
      }
      let written = 0;
      while (written < chunk.byteLength) {
        written += (await file.write(chunk, written, chunk.byteLength - written)).bytesWritten;
      }
    });
    await file.close();
    return { filePath, head: head.slice(0, headLength), size };
  } catch (error) {
    await file.close().catch(() => {});
    await unlink(filePath).catch(() => {});
    throw error;
  }
}
