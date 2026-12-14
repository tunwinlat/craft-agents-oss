import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  beginNativeCodexAuthChange, closeNativeCodexClients, liveNativeCodexClientCount, NATIVE_CODEX_AUTH_CHANGE_BUSY_ERROR,
  waitForNativeCodexAuthChange,
} from './auth-change.ts';
import { startCodexSessionClient } from './session-client.ts';
import type { NativeCodexHost } from './session-runtime.ts';

// A stand-in for `codex app-server` that logs each spawn (pid) to $CODEX_HOME/spawns. Never the real profile.
const FAKE_SERVER = String.raw`
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
appendFileSync(process.env.CODEX_HOME + '/spawns', process.pid + '\n');
createInterface({ input: process.stdin }).on('line', line => {
  const { id } = JSON.parse(line);
  if (id !== undefined) process.stdout.write(JSON.stringify({ id, result: {} }) + '\n');
});
`;

let dir: string;
let host: NativeCodexHost;

const spawns = () => existsSync(join(dir, 'spawns')) ? readFileSync(join(dir, 'spawns'), 'utf8').trim().split('\n').filter(Boolean).map(Number) : [];
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const tick = (ms = 50) => new Promise(resolve => setTimeout(resolve, ms));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'craft-codex-gate-'));
  const executable = join(dir, 'codex');
  writeFileSync(executable, `#!${process.execPath}\n${FAKE_SERVER}`, { mode: 0o700 });
  host = { executable, profileDir: dir, pathDirs: [dir], disabledFeatures: [] };
});

afterEach(async () => {
  await closeNativeCodexClients();
  rmSync(dir, { recursive: true, force: true });
});

test('a start during a sign-in change waits for it to end, then spawns', async () => {
  const change = await beginNativeCodexAuthChange();
  let started = false;
  const pending = startCodexSessionClient(host, dir).then(client => { started = true; return client; });
  await tick(300);
  expect(started).toBe(false);
  expect(spawns()).toEqual([]);
  change.end();
  const client = await pending;
  expect(spawns().length).toBe(1);
  await client.closeAndWait();
});

test("the change's own token passes the gate; other starts still wait", async () => {
  const change = await beginNativeCodexAuthChange();
  try {
    const own = await startCodexSessionClient(host, dir, undefined, { authChange: change.token });
    const other = Symbol('other');
    let started = false;
    const waiting = startCodexSessionClient(host, dir, undefined, { authChange: other }).then(c => { started = true; return c; });
    await tick(200);
    expect(started).toBe(false);
    // closeOtherClients spares the change's own app-server.
    await change.closeOtherClients();
    expect(own.isClosed).toBe(false);
    await own.closeAndWait();
    change.end();
    await (await waiting).closeAndWait();
  } finally {
    change.end();
  }
});

test('a waiting start fails cleanly when aborted (no deadlock with a session release) or at the deadline', async () => {
  const change = await beginNativeCodexAuthChange();
  try {
    const abort = new AbortController();
    const waiting = startCodexSessionClient(host, dir, undefined, { signal: abort.signal });
    abort.abort();
    await expect(waiting).rejects.toThrow('cancelled');
    await expect(waitForNativeCodexAuthChange(Date.now() + 50)).rejects.toThrow(NATIVE_CODEX_AUTH_CHANGE_BUSY_ERROR);
    expect(spawns()).toEqual([]);
  } finally {
    change.end();
  }
});

test('sign-in changes run one at a time; the gate stays shut until the last one ends', async () => {
  const first = await beginNativeCodexAuthChange();
  let secondBegan = false;
  const second = beginNativeCodexAuthChange().then(c => { secondBegan = true; return c; });
  let started = false;
  const waiting = startCodexSessionClient(host, dir).then(c => { started = true; return c; });
  await tick();
  expect(secondBegan).toBe(false);
  first.end();
  const change = await second;
  await tick(200);
  expect(started).toBe(false);
  change.end();
  await (await waiting).closeAndWait();
});

test('the registry holds every live app-server, from spawn to exit, and closing waits for the exits', async () => {
  const a = await startCodexSessionClient(host, dir);
  const b = await startCodexSessionClient(host, dir, undefined, { restricted: true });
  expect(liveNativeCodexClientCount()).toBe(2);
  const pids = spawns();
  expect(pids.every(alive)).toBe(true);
  await closeNativeCodexClients();
  expect(a.isClosed && b.isClosed).toBe(true);
  expect(pids.some(alive)).toBe(false);
  expect(liveNativeCodexClientCount()).toBe(0);
});
