/**
 * The OAuth loopback listener holds the port on both 127.0.0.1 and ::1, so no other local
 * process can take the other address family and receive the redirect for `localhost` (#66).
 */
import { afterEach, describe, expect, it } from 'bun:test';
import { request } from 'node:http';
import { createServer, type Server } from 'node:net';

import { createCallbackServer, type CallbackServer } from '../callback-server.ts';

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

function listen(port: number, host: string): Promise<Server | null> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once('error', () => resolve(null));
    server.listen(port, host, () => {
      cleanups.push(() => server.close());
      resolve(server);
    });
  });
}

/** A port that is currently free on 127.0.0.1 (and ::1 when present). */
async function freePort(): Promise<number> {
  const probe = await listen(0, '127.0.0.1');
  const port = (probe!.address() as { port: number }).port;
  await new Promise<void>((resolve) => probe!.close(() => resolve()));
  return port;
}

async function ipv6Available(): Promise<boolean> {
  const probe = await listen(0, '::1');
  if (!probe) return false;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return true;
}

// node:http rather than fetch: other test files replace globalThis.fetch
function get(url: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(url, { agent: false }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode ?? 0)); });
    req.on('error', reject);
    req.end();
  });
}

async function track(server: Promise<CallbackServer>): Promise<CallbackServer> {
  const created = await server;
  cleanups.push(() => void created.close());
  return created;
}

describe('createCallbackServer loopback binding', () => {
  it('listens on 127.0.0.1 and, when available, ::1 on the same port', async () => {
    const port = await freePort();
    const server = await track(createCallbackServer({ port }));
    server.expectState('s');
    expect(server.url).toBe(`http://localhost:${port}`);

    // Both families are taken by us: nobody else can bind them now
    expect(await listen(port, '127.0.0.1')).toBeNull();
    if (await ipv6Available()) {
      expect(await listen(port, '::1')).toBeNull();
    }

    // The callback arrives on the IPv4 literal
    expect(await get(`http://127.0.0.1:${port}/callback?code=c&state=s`)).toBe(200);
    expect((await server.promise).query).toEqual({ code: 'c', state: 's' });
  });

  it('refuses a port another process already holds on 127.0.0.1', async () => {
    const port = await freePort();
    expect(await listen(port, '127.0.0.1')).not.toBeNull();
    await expect(createCallbackServer({ port })).rejects.toThrow(`Port ${port} is already in use`);
  });

  it('refuses a port another process already holds on ::1 only, and releases 127.0.0.1', async () => {
    if (!(await ipv6Available())) return; // IPv6-less host: nothing to squat
    const port = await freePort();
    expect(await listen(port, '::1')).not.toBeNull();
    await expect(createCallbackServer({ port })).rejects.toThrow(`Port ${port} is already in use`);
    // The half-bound IPv4 listener was closed
    const again = await listen(port, '127.0.0.1');
    expect(again).not.toBeNull();
  });

  it('closes both listeners after the callback', async () => {
    const port = await freePort();
    const server = await track(createCallbackServer({ port }));
    server.expectState('s');
    await get(`http://127.0.0.1:${port}/callback?code=c&state=s`);
    await server.promise;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await listen(port, '127.0.0.1')).not.toBeNull();
    if (await ipv6Available()) {
      expect(await listen(port, '::1')).not.toBeNull();
    }
  });
});
