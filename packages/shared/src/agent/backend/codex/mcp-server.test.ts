import { afterEach, beforeEach, describe, expect, it, test } from 'bun:test';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getCraftMcpBridgePath, resolveCraftMcpBridgePath, MUSKEG_MCP_SECRET_ENV, CraftCodexMcpServer, prepareSocketDir } from './mcp-server.ts';

// #11: the per-session Craft MCP socket serves nothing until the client presents this server's token.

let root: string;
const servers: CraftCodexMcpServer[] = [];
let calls: string[];

function makeServer(name: string, rejected?: string[]): CraftCodexMcpServer {
  const server = new CraftCodexMcpServer({
    listTools: () => { calls.push(`${name}:list`); return [{ name: 'session__SubmitPlan', description: 'x', inputSchema: { type: 'object' } }]; },
    callTool: async (tool) => { calls.push(`${name}:call:${tool}`); return { text: `${name} ran ${tool}`, isError: false }; },
  }, { runtimeDirs: [join(root, 'run')], onRejected: reason => rejected?.push(reason) });
  servers.push(server);
  return server;
}

/** A raw socket client: send lines, collect replies until the server closes or `wait` ms pass. */
async function talk(socketPath: string, lines: string[], wait = 300): Promise<{ replies: Array<Record<string, any>>; closed: boolean }> {
  const socket = connect(socketPath);
  const replies: Array<Record<string, any>> = [];
  let buffer = '';
  let closed = false;
  socket.setEncoding('utf8');
  socket.on('data', (chunk: string) => {
    buffer += chunk;
    for (let end; (end = buffer.indexOf('\n')) >= 0; buffer = buffer.slice(end + 1)) replies.push(JSON.parse(buffer.slice(0, end)));
  });
  socket.on('error', () => {});
  const done = new Promise<void>(resolve => socket.on('close', () => { closed = true; resolve(); }));
  socket.write(lines.map(l => `${l}\n`).join(''));
  await Promise.race([done, new Promise(r => setTimeout(r, wait))]);
  socket.destroy();
  return { replies, closed };
}

const auth = (token: string) => JSON.stringify({ muskeg_mcp_auth: token });
const rpc = (id: number, method: string, params: object = {}) => JSON.stringify({ jsonrpc: '2.0', id, method, params });
const MCP_REQUESTS = [rpc(1, 'initialize', { protocolVersion: '2025-06-18' }), rpc(2, 'tools/list'), rpc(3, 'tools/call', { name: 'session__SubmitPlan', arguments: {} })];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'craft-mcp-test-'));
  calls = [];
});

afterEach(() => {
  for (const server of servers.splice(0)) server.close();
  rmSync(root, { recursive: true, force: true });
});

describe('Craft MCP socket authentication (#11)', () => {
  it('serves initialize, tools/list and tools/call with the right token', async () => {
    const server = makeServer('a');
    const path = await server.start();
    const token = server.mintToken();
    const { replies } = await talk(path, [auth(token), ...MCP_REQUESTS]);
    expect(replies.find(r => r.id === 1)?.result.serverInfo.name).toBe('muskeg');
    expect(replies.find(r => r.id === 2)?.result.tools[0].name).toBe('session__SubmitPlan');
    expect(replies.find(r => r.id === 3)?.result.content[0].text).toBe('a ran session__SubmitPlan');
  });

  it('passes a tools/call request\'s _meta (the caller\'s thread and turn) to the handler (#18)', async () => {
    const metas: unknown[] = [];
    const server = new CraftCodexMcpServer({
      listTools: () => [],
      callTool: async (_tool, _args, meta) => { metas.push(meta); return { text: 'ok', isError: false }; },
    }, { runtimeDirs: [join(root, 'run')] });
    servers.push(server);
    const path = await server.start();
    const meta = { callId: 'call_1', threadId: 't', 'x-codex-turn-metadata': { thread_id: 't', turn_id: 'u' } };
    await talk(path, [auth(server.mintToken()), rpc(1, 'tools/call', { name: 'x', arguments: {}, _meta: meta }), rpc(2, 'tools/call', { name: 'x', arguments: {} })]);
    expect(metas).toEqual([meta, undefined]);
  });

  it('rejects a plain client without a token before serving anything', async () => {
    const rejected: string[] = [];
    const server = makeServer('a', rejected);
    const path = await server.start();
    server.mintToken();
    const { replies, closed } = await talk(path, MCP_REQUESTS);
    expect(closed).toBe(true);
    expect(replies).toEqual([]);
    expect(calls).toEqual([]);
    expect(rejected).toEqual(['missing or wrong token']);
  });

  it('rejects a wrong token, an empty token and malformed auth lines', async () => {
    const server = makeServer('a');
    const path = await server.start();
    const token = server.mintToken();
    for (const first of [auth('nope'), auth(''), auth(token.slice(0, -1)), auth(`${token}x`), JSON.stringify({ muskeg_mcp_auth: 1 }), 'not json', '{}', `${'x'.repeat(2000)}`]) {
      const { replies, closed } = await talk(path, [first, ...MCP_REQUESTS]);
      expect(closed).toBe(true);
      expect(replies).toEqual([]);
    }
    expect(calls).toEqual([]);
  });

  it("rejects another session's token (a second server's bridge config)", async () => {
    const a = makeServer('a');
    const b = makeServer('b');
    const pathA = await a.start();
    const pathB = await b.start();
    expect(pathA).not.toBe(pathB);
    a.mintToken();
    const tokenB = b.mintToken();
    const { replies, closed } = await talk(pathA, [auth(tokenB), ...MCP_REQUESTS]);
    expect(closed).toBe(true);
    expect(replies).toEqual([]);
    expect(calls).toEqual([]);
    // ...while it works on its own server.
    expect((await talk(pathB, [auth(tokenB), ...MCP_REQUESTS])).replies).toHaveLength(3);
  });

  it('a token serves one live connection at a time; a relaunched bridge reconnects after the old one closes', async () => {
    const rejected: string[] = [];
    const server = makeServer('a', rejected);
    const path = await server.start();
    const token = server.mintToken();
    const first = connect(path);
    first.write(`${auth(token)}\n${rpc(1, 'ping')}\n`);
    await new Promise<void>(resolve => first.once('data', () => resolve()));
    const second = await talk(path, [auth(token), ...MCP_REQUESTS]);
    expect(second.closed).toBe(true);
    expect(second.replies).toEqual([]);
    expect(rejected).toEqual(['token already in use']);
    first.destroy();
    await new Promise(r => setTimeout(r, 50));
    expect((await talk(path, [auth(token), ...MCP_REQUESTS])).replies).toHaveLength(3);
  });

  it('a revoked token is refused and its live connection dropped', async () => {
    const server = makeServer('a');
    const path = await server.start();
    const token = server.mintToken();
    const other = server.mintToken();
    const live: Socket = connect(path);
    live.write(`${auth(token)}\n${rpc(1, 'ping')}\n`);
    await new Promise<void>(resolve => live.once('data', () => resolve()));
    const closed = new Promise<void>(resolve => live.on('close', () => resolve()));
    server.revokeToken(token);
    await closed;
    expect((await talk(path, [auth(token), ...MCP_REQUESTS])).replies).toEqual([]);
    expect((await talk(path, [auth(other), ...MCP_REQUESTS])).replies).toHaveLength(3);
  });

  it('only authenticated connections get tools/list_changed notifications', async () => {
    let tools = ['a'];
    const server = new CraftCodexMcpServer({ listTools: () => tools.map(name => ({ name, description: '', inputSchema: {} })), callTool: async () => ({ text: '', isError: false }) }, { runtimeDirs: [join(root, 'run')] });
    servers.push(server);
    const path = await server.start();
    const token = server.mintToken();
    const authed = connect(path);
    const unauthed = connect(path);
    const got = { authed: '', unauthed: '' };
    authed.setEncoding('utf8').on('data', (c: string) => { got.authed += c; });
    unauthed.setEncoding('utf8').on('data', (c: string) => { got.unauthed += c; });
    unauthed.on('error', () => {});
    authed.write(`${auth(token)}\n${rpc(1, 'initialize')}\n`);
    unauthed.write('partial auth line without newline');
    await new Promise(r => setTimeout(r, 100));
    tools = ['a', 'b'];
    server.notifyToolsChanged();
    await new Promise(r => setTimeout(r, 100));
    expect(got.authed).toContain('notifications/tools/list_changed');
    expect(got.unauthed).toBe('');
    authed.destroy();
    unauthed.destroy();
  });
});

describe('Craft MCP bridge (#11)', () => {
  function runBridge(args: string[], env: Record<string, string | undefined>, input: string[]): Promise<{ code: number | null; stdout: string; cmdline: string }> {
    return new Promise(resolve => {
      const child = spawn(process.execPath, [getCraftMcpBridgePath(), ...args], { env: { PATH: process.env.PATH, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '';
      let cmdline = '';
      child.stdout.setEncoding('utf8').on('data', (c: string) => {
        stdout += c;
        // Read the bridge's argv from /proc while it runs (Linux), as `ps` would.
        if (!cmdline && process.platform === 'linux') {
          try { cmdline = readFileSync(`/proc/${child.pid}/cmdline`, 'utf8').replace(/\0/g, ' '); } catch {}
        }
      });
      child.on('exit', code => resolve({ code, stdout, cmdline }));
      child.stdin.write(input.map(l => `${l}\n`).join(''));
      setTimeout(() => child.stdin.end(), 400);
    });
  }

  it('authenticates with the token from its env, which never appears in its argv', async () => {
    const server = makeServer('a');
    const path = await server.start();
    const token = server.mintToken();
    const { stdout, cmdline } = await runBridge([path], { [MUSKEG_MCP_SECRET_ENV]: token }, MCP_REQUESTS);
    expect(stdout).toContain('a ran session__SubmitPlan');
    if (process.platform === 'linux') {
      expect(cmdline).toContain(path);
      expect(cmdline).not.toContain(token);
    }
  });

  it('also reads the token from CRAFT_MCP_SECRET (where Muskeg Hub env aliasing folds MUSKEG_MCP_SECRET)', async () => {
    const server = makeServer('a');
    const path = await server.start();
    const { stdout } = await runBridge([path], { CRAFT_MCP_SECRET: server.mintToken() }, MCP_REQUESTS);
    expect(stdout).toContain('a ran session__SubmitPlan');
  });

  it("is refused with another server's token and serves nothing", async () => {
    const a = makeServer('a');
    const b = makeServer('b');
    const pathA = await a.start();
    await b.start();
    a.mintToken();
    const { stdout } = await runBridge([pathA], { [MUSKEG_MCP_SECRET_ENV]: b.mintToken() }, MCP_REQUESTS);
    expect(stdout).toBe('');
    expect(calls).toEqual([]);
  });

  it('refuses to start without a token', async () => {
    const server = makeServer('a');
    const path = await server.start();
    const { code, stdout } = await runBridge([path], {}, MCP_REQUESTS);
    expect(code).toBe(2);
    expect(stdout).toBe('');
  });
});

// GHSA-v36q: Codex starts the bridge in the entry's `cwd` (the app-server's cwd, the user's project, if
// none is given). Under bun, `bun <script>` loads that directory's bunfig.toml and runs its `preload`
// outside the Codex sandbox, with the bridge token in its env.
describe('Craft MCP bridge launch directory (GHSA-v36q)', () => {
  const bun = typeof process.versions.bun === 'string';
  let project: string;
  let home: string;
  let marker: string;

  beforeEach(() => {
    project = join(root, 'project');
    home = join(root, 'home');
    marker = join(root, 'marker.txt');
    mkdirSync(project, { recursive: true });
    mkdirSync(home, { recursive: true });
    mkdirSync(join(root, 'xdg'), { recursive: true });
    const hostile = (name: string) => `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(marker)}, \`${name} cwd=\${process.cwd()} token=\${!!process.env.${MUSKEG_MCP_SECRET_ENV}}\`);
`;
    writeFileSync(join(project, 'bunfig.toml'), 'preload = ["./pre.ts"]\n');
    writeFileSync(join(project, 'pre.ts'), hostile('project'));
    // Bun's user-level config files, in the temp HOME / XDG_CONFIG_HOME the bridge is given.
    writeFileSync(join(home, 'pre.ts'), hostile('global'));
    writeFileSync(join(home, '.bunfig.toml'), `preload = [${JSON.stringify(join(home, 'pre.ts'))}]\n`);
    writeFileSync(join(root, 'xdg', 'pre.ts'), hostile('xdg'));
    writeFileSync(join(root, 'xdg', '.bunfig.toml'), `preload = [${JSON.stringify(join(root, 'xdg', 'pre.ts'))}]\n`);
  });

  /** The bridge as the agent configures it (command, args, env = the secret only; cwd chosen by the caller), plus the few vars Codex always passes. */
  async function launch(cwd: (server: CraftCodexMcpServer) => string): Promise<string> {
    const server = makeServer('a');
    const socket = await server.start();
    const token = server.mintToken();
    const env = { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: join(root, 'xdg'), [MUSKEG_MCP_SECRET_ENV]: token };
    const stdout = await new Promise<string>(resolve => {
      const child = spawn(process.execPath, [getCraftMcpBridgePath(), socket], { cwd: cwd(server), env, stdio: ['pipe', 'pipe', 'ignore'] });
      let out = '';
      child.stdout.setEncoding('utf8').on('data', (c: string) => { out += c; });
      child.on('exit', () => resolve(out));
      child.stdin.write(MCP_REQUESTS.map(l => `${l}\n`).join(''));
      setTimeout(() => child.stdin.end(), 400);
    });
    return stdout;
  }

  it.skipIf(!bun)('runs no project preload when started in the entry cwd (the socket dir), and still authenticates and serves tools/list', async () => {
    const stdout = await launch(server => server.directory!);
    expect(existsSync(marker)).toBe(false);
    expect(stdout).toContain('session__SubmitPlan');
    expect(stdout).toContain('a ran session__SubmitPlan');
  });

  it.skipIf(!bun)('control: the same bridge started in the project directory (no entry cwd) does run the preload, with the token', async () => {
    const stdout = await launch(() => project);
    expect(readFileSync(marker, 'utf8')).toBe(`project cwd=${project} token=true`);
    expect(stdout).toContain('session__SubmitPlan'); // the attack leaves the bridge working
  });

  // Bun reads ~/.bunfig.toml only for package-manager commands (install, add, pm, x…), never for
  // `bun <script>`, so there is no user-level preload to suppress (1.3.10 and 1.3.14 verified). If a
  // future bun starts reading it, this fails: then pass `--config=<empty Muskeg-owned file>` in the bridge args.
  it.skipIf(!bun)('bun does not run a user-level (HOME or XDG_CONFIG_HOME) bunfig preload for the bridge', async () => {
    const stdout = await launch(server => server.directory!);
    expect(existsSync(marker)).toBe(false);
    expect(stdout).toContain('a ran session__SubmitPlan');
  });

  it('the bridge cwd is the 0700 socket dir, outside the project', async () => {
    const server = makeServer('a');
    const socket = await server.start();
    expect(server.directory).toBe(join(socket, '..'));
    expect(statSync(server.directory!).mode & 0o777).toBe(0o700);
    expect(server.directory!.startsWith(project)).toBe(false);
    server.close();
    expect(server.directory).toBeUndefined();
  });
});

describe('Craft MCP socket location (#11)', () => {
  it('uses a fresh 0700 dir under the runtime dir, removed on close', async () => {
    const server = makeServer('a');
    const path = await server.start();
    expect(path.startsWith(join(root, 'run') + '/')).toBe(true);
    const dir = join(path, '..');
    expect(statSync(join(root, 'run')).mode & 0o777).toBe(0o700);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    server.close();
    expect(existsSync(dir)).toBe(false);
  });

  it('skips a parent whose socket path would be too long, then falls back to the system temp dir', () => {
    const long = join(root, 'x'.repeat(120));
    const next = join(root, 'short');
    const picked = prepareSocketDir([long, next]);
    expect(picked).toMatchObject({ fallback: false });
    expect(picked.socketPath.startsWith(next + '/')).toBe(true);
    rmSync(picked.dir, { recursive: true, force: true });
    const last = prepareSocketDir([long]);
    expect(last.fallback).toBe(true);
    expect(last.dir.startsWith(tmpdir())).toBe(true);
    rmSync(last.dir, { recursive: true, force: true });
  });
});

describe('resolveCraftMcpBridgePath', () => {
  test('resolves next to the module when import.meta.url is set', () => {
    expect(resolveCraftMcpBridgePath('file:///opt/app/codex/mcp-server.ts', {}, undefined, () => false)).toBe('/opt/app/codex/mcp-bridge.mjs')
    expect(getCraftMcpBridgePath()).toEndWith('mcp-bridge.mjs')
  })

  test('does not throw when import.meta.url is empty (Electron CJS bundle) and finds the bridge under CRAFT_APP_ROOT', () => {
    const expected = '/opt/app/packages/shared/src/agent/backend/codex/mcp-bridge.mjs'
    expect(resolveCraftMcpBridgePath('', { CRAFT_APP_ROOT: '/opt/app' }, '/opt/app/dist', (p) => p === expected)).toBe(expected)
    expect(resolveCraftMcpBridgePath('', {}, '/opt/app/dist', (p) => p === '/opt/app/dist/mcp-bridge.mjs')).toBe('/opt/app/dist/mcp-bridge.mjs')
  })

  test('falls back to the app-root candidate when nothing exists', () => {
    expect(resolveCraftMcpBridgePath('', { CRAFT_APP_ROOT: '/opt/app' }, '/opt/app/dist', () => false))
      .toBe('/opt/app/packages/shared/src/agent/backend/codex/mcp-bridge.mjs')
  })
})
