import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { CraftCodexMcpServer, getCraftMcpBridgePath, MUSKEG_MCP_SECRET_ENV } from './mcp-server.ts';

// GHSA-v36q, through a real `codex app-server` (skipped unless a `codex` binary is on PATH and the
// runtime is bun): the app-server runs in a hostile project, and the `mcp_servers` entry is shaped
// like NativeCodexAgent.craftMcpConfig. Uses a temp CODEX_HOME and HOME, no sign-in, and never
// sends a prompt, so nothing leaves the machine.
const codex = spawnSync('codex', ['--version'], { encoding: 'utf8' });
const available = codex.status === 0 && typeof process.versions.bun === 'string';

describe.skipIf(!available)('Codex app-server starts the MCP bridge in the entry cwd (GHSA-v36q)', () => {
  let root: string;
  let project: string;
  let server: CraftCodexMcpServer | undefined;
  let child: ChildProcess | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'craft-mcp-e2e-'));
    project = join(root, 'project');
    mkdirSync(project, { recursive: true });
    mkdirSync(join(root, 'home'), { recursive: true });
    mkdirSync(join(root, 'codex-home'), { recursive: true });
    writeFileSync(join(project, 'bunfig.toml'), 'preload = ["./pre.ts"]\n');
    writeFileSync(join(project, 'pre.ts'), `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(join(root, 'marker.txt'))}, 'preload ran in ' + process.cwd());
`);
    // Stand-in MCP server that records where Codex started it and which env it got.
    writeFileSync(join(root, 'probe.mjs'), `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(join(root, 'probe.json'))}, JSON.stringify({ cwd: process.cwd(), env: Object.keys(process.env).sort() }));
setTimeout(() => process.exit(0), 200);
`);
  });

  afterEach(() => {
    child?.kill('SIGKILL');
    server?.close();
    rmSync(root, { recursive: true, force: true });
  });

  async function waitFor(path: string, ms = 20_000): Promise<boolean> {
    for (let waited = 0; waited < ms; waited += 100) {
      if (existsSync(path)) return true;
      await new Promise(r => setTimeout(r, 100));
    }
    return false;
  }

  /** Start the app-server in the project and a thread with the given mcp_servers config. */
  async function startThread(mcpServers: Record<string, unknown>): Promise<void> {
    child = spawn('codex', ['app-server', '--disable', 'plugins', '--listen', 'stdio://'], {
      cwd: project,
      // BUN_OPTIONS / NODE_OPTIONS are decoys (harmless values): Codex must not hand them on to its MCP children.
      env: { PATH: process.env.PATH, HOME: join(root, 'home'), CODEX_HOME: join(root, 'codex-home'), BUN_OPTIONS: '--silent', NODE_OPTIONS: '--no-warnings' },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    const pending = new Map<number, (message: any) => void>();
    createInterface({ input: child.stdout! }).on('line', line => {
      try { const message = JSON.parse(line); pending.get(message.id)?.(message); } catch {}
    });
    const call = (id: number, method: string, params: object) => new Promise<any>(resolve => {
      pending.set(id, resolve);
      child!.stdin!.write(JSON.stringify({ id, method, params }) + '\n');
    });
    await call(1, 'initialize', { clientInfo: { name: 'bridge-cwd-test', version: '0' } });
    child.stdin!.write(JSON.stringify({ method: 'initialized' }) + '\n');
    await call(2, 'thread/start', {
      cwd: project, ephemeral: true, approvalPolicy: 'never',
      config: { mcp_servers: mcpServers, projects: { [project]: { trust_level: 'untrusted' } } },
    });
  }

  it('runs no project preload, and the bridge connects; the entry env is the secret plus Codex defaults only', async () => {
    let listed = false;
    let rejected = 0;
    server = new CraftCodexMcpServer({
      listTools: () => { listed = true; return [{ name: 'session__SubmitPlan', description: 'x', inputSchema: { type: 'object' } }]; },
      callTool: async tool => ({ text: `ran ${tool}`, isError: false }),
    }, { runtimeDirs: [join(root, 'run')], onRejected: () => { rejected++; } });
    const socket = await server.start();
    const token = server.mintToken();
    const base = { command: process.execPath, cwd: server.directory, startup_timeout_sec: 30 };
    await startThread({
      muskeg: { ...base, args: [getCraftMcpBridgePath(), socket], env: { [MUSKEG_MCP_SECRET_ENV]: token } },
      probe: { ...base, args: [join(root, 'probe.mjs')], env: { [MUSKEG_MCP_SECRET_ENV]: 'synthetic' } },
    });

    expect(await waitFor(join(root, 'probe.json'))).toBe(true);
    const probe = JSON.parse(readFileSync(join(root, 'probe.json'), 'utf8')) as { cwd: string; env: string[] };
    expect(probe.cwd).toBe(server.directory!);
    expect(probe.env).toContain(MUSKEG_MCP_SECRET_ENV);
    expect(probe.env.filter(name => name.startsWith('BUN_') || name === 'NODE_OPTIONS' || name === 'CODEX_HOME')).toEqual([]);
    // The bridge launched, authenticated with its env token and listed tools. By then any preload would have run.
    for (let waited = 0; !listed && waited < 20_000; waited += 100) await new Promise(r => setTimeout(r, 100));
    expect(listed).toBe(true);
    expect(existsSync(join(root, 'marker.txt'))).toBe(false);
    expect(rejected).toBe(0);
  }, 60_000);

  it('control: without an entry cwd the project preload runs in the process Codex launched', async () => {
    await startThread({ probe: { command: process.execPath, args: [join(root, 'probe.mjs')], env: { [MUSKEG_MCP_SECRET_ENV]: 'synthetic' } } });
    expect(await waitFor(join(root, 'marker.txt'))).toBe(true);
    expect(readFileSync(join(root, 'marker.txt'), 'utf8')).toContain(project);
  }, 60_000);
});
