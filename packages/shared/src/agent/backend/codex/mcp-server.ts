import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveConfigDir } from '../../../config/paths.ts';
import { MUSKEG_MCP_SERVER_NAME } from './bridge-names.ts';

/**
 * A per-session MCP server that gives Codex Craft's session and source tools. Codex launches
 * `mcp-bridge.mjs`, which relays stdio to this Unix socket. Unlike thread-start dynamic tools,
 * the list can change mid-thread (`notifications/tools/list_changed`), so sources enabled later
 * appear as real tools.
 *
 * Authentication (#11): every connection must first send `{"muskeg_mcp_auth":"<token>"}` with a
 * token minted by {@link CraftCodexMcpServer.mintToken}; anything else (no line, a wrong token, a
 * token of another server) closes the connection before any MCP request is served. The token
 * reaches the bridge through the `env` of the `mcp_servers.muskeg` entry, which Craft sends to the
 * app-server over JSON-RPC (thread/start, resume, fork) — never through any process's argv. A
 * token serves one live connection at a time, and is revoked when its app-server closes.
 */
export { MUSKEG_MCP_SERVER_NAME, LEGACY_CRAFT_MCP_SERVER_NAME } from './bridge-names.ts';

/** Repo-relative location of the bridge script (also its path inside a packaged app root). */
const BRIDGE_RELATIVE_PATH = join('packages', 'shared', 'src', 'agent', 'backend', 'codex', 'mcp-bridge.mjs');

/**
 * Absolute path of `mcp-bridge.mjs`, resolved on first use.
 *
 * Next to this module when it runs as ESM (Bun server, tests). In the Electron main CJS bundle
 * esbuild leaves `import.meta.url` empty, and resolving it at module load threw
 * `TypeError: Invalid URL` and killed the app on startup. There the bridge is looked up under
 * `CRAFT_APP_ROOT` (repo root in dev, app path when packaged) and next to the bundle; the first
 * existing candidate wins, otherwise the app-root path is returned so a missing file surfaces
 * when Codex launches it, not at app start.
 */
export function resolveCraftMcpBridgePath(
  metaUrl: string | undefined = import.meta.url,
  env: Record<string, string | undefined> = process.env,
  bundleDir: string | undefined = typeof __dirname === 'string' ? __dirname : undefined,
  exists: (path: string) => boolean = existsSync,
): string {
  if (metaUrl) {
    try {
      return fileURLToPath(new URL('./mcp-bridge.mjs', metaUrl));
    } catch {
      // fall through to the bundle lookup
    }
  }
  const candidates = [
    env.CRAFT_APP_ROOT ? join(env.CRAFT_APP_ROOT, BRIDGE_RELATIVE_PATH) : undefined,
    bundleDir ? join(bundleDir, 'mcp-bridge.mjs') : undefined,
    bundleDir ? join(bundleDir, BRIDGE_RELATIVE_PATH) : undefined,
    join(process.cwd(), BRIDGE_RELATIVE_PATH),
  ].filter((c): c is string => !!c);
  return candidates.find((c) => exists(c)) ?? candidates[0]!;
}

let cachedBridgePath: string | undefined;
/** {@link resolveCraftMcpBridgePath}, cached after the first call. */
export function getCraftMcpBridgePath(): string {
  cachedBridgePath ??= resolveCraftMcpBridgePath();
  return cachedBridgePath;
}

export interface CraftMcpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface CraftMcpHandlers {
  listTools(): CraftMcpTool[];
  /**
   * `meta` is the request's `_meta`. Codex 0.177.1 sends the caller's identity there on a model's
   * tools/call: `threadId`, `callId` (the mcpToolCall item id), and `x-codex-turn-metadata`
   * (`thread_id`, `turn_id`, ...).
   */
  callTool(name: string, args: Record<string, unknown>, meta?: Record<string, unknown>): Promise<{ text: string; isError: boolean }>;
}

/** Craft `mcp__linear__list_issues` ↔ MCP tool `linear__list_issues` (Codex: `mcp__muskeg__linear__list_issues`). */
export function toMuskegMcpToolName(craftName: string): string {
  return craftName.startsWith('mcp__') ? craftName.slice('mcp__'.length) : craftName;
}

export function fromMuskegMcpToolName(mcpName: string): string {
  return mcpName.startsWith('mcp__') ? mcpName : `mcp__${mcpName}`;
}

type Json = Record<string, unknown>;
const MAX_LINE = 16 * 1024 * 1024;

/** Env var that carries the token to the bridge. Contains "SECRET", so Codex's default
 * `shell_environment_policy` excludes would also drop it if it ever reached a Codex shell. */
export const MUSKEG_MCP_SECRET_ENV = 'MUSKEG_MCP_SECRET';
/** Key of the bridge's first line on the socket. */
export const MUSKEG_MCP_AUTH_KEY = 'muskeg_mcp_auth';
/** The auth line must arrive this fast and be this short. */
const AUTH_TIMEOUT_MS = 10_000;
const MAX_AUTH_LINE = 1024;
/** Unix socket paths: sun_path is 108 bytes on Linux, 104 on macOS (both NUL-terminated). */
const MAX_SOCKET_PATH = process.platform === 'linux' ? 107 : 103;

/** Default parent dirs for the per-server socket dir, best first (see {@link prepareSocketDir}). */
export function defaultCraftMcpRuntimeDirs(): string[] {
  // Resolved per call (same value as CONFIG_DIR in production; tests point CRAFT_CONFIG_DIR elsewhere).
  const dirs = [join(resolveConfigDir(), 'run')];
  if (process.env.XDG_RUNTIME_DIR) dirs.push(join(process.env.XDG_RUNTIME_DIR, 'craft-agent'));
  return dirs;
}

/** A 0700 dir owned by us (created if missing, never through a symlink); false if unusable. */
function ensurePrivateDir(dir: string): boolean {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) return false;
    if ((stat.mode & 0o777) !== 0o700) chmodSync(dir, 0o700);
    return true;
  } catch {
    return false;
  }
}

/**
 * Make a fresh private dir for one server's socket under the first usable parent whose socket
 * path fits the Unix limit. Parents are Craft's config dir (`<config>/run`, which no Codex
 * sandbox can write: it is never a writable root or the cwd, see `runCwd`), then
 * `$XDG_RUNTIME_DIR/craft-agent`. The system temp dir is the last resort for very long paths,
 * with a warning; the token, not the location, is what keeps other processes out.
 */
export function prepareSocketDir(parents: string[] = defaultCraftMcpRuntimeDirs()): { dir: string; socketPath: string; fallback: boolean } {
  for (const parent of parents) {
    // mkdtemp adds 6 chars: <parent>/m-XXXXXX/s
    if (Buffer.byteLength(join(parent, 'm-XXXXXX', 's')) > MAX_SOCKET_PATH) continue;
    if (!ensurePrivateDir(parent)) continue;
    try {
      const dir = mkdtempSync(join(parent, 'm-'));
      return { dir, socketPath: join(dir, 's'), fallback: false };
    } catch {
      continue;
    }
  }
  const dir = mkdtempSync(join(tmpdir(), 'muskeg-mcp-'));
  console.warn(`[codex] Muskeg Hub MCP socket falls back to ${dir}: the config dir path is too long for a Unix socket.`);
  return { dir, socketPath: join(dir, 's'), fallback: true };
}

const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest();

interface TokenState {
  digest: Buffer;
  /** The connection currently authenticated with this token (one at a time). */
  live?: Socket;
}

export class CraftCodexMcpServer {
  private server?: Server;
  private dir?: string;
  private socketPath?: string;
  /** Authenticated connections (the only ones that get notifications). */
  private readonly sockets = new Set<Socket>();
  /** Every open connection, authenticated or not (closed on close()). */
  private readonly connections = new Set<Socket>();
  private readonly tokens = new Set<TokenState>();
  private lastListing = '';

  constructor(
    private readonly handlers: CraftMcpHandlers,
    private readonly options: { runtimeDirs?: string[]; onRejected?: (reason: string) => void } = {},
  ) {}

  /**
   * The private (0700) dir that holds the socket while the server runs. The agent also uses it as
   * the bridge's working directory: Codex starts MCP servers in the app-server's cwd otherwise,
   * which is the user's project, and bun would run that project's `bunfig.toml` preload there.
   */
  get directory(): string | undefined {
    return this.dir;
  }

  /** Start listening (idempotent). Returns the socket path for the bridge. */
  async start(): Promise<string> {
    if (this.socketPath) return this.socketPath;
    const { dir, socketPath } = prepareSocketDir(this.options.runtimeDirs);
    this.dir = dir;
    const server = createServer(socket => this.accept(socket));
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(socketPath, () => { server.off('error', reject); resolve(); });
      });
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      this.dir = undefined;
      throw error;
    }
    this.server = server;
    this.socketPath = socketPath;
    return socketPath;
  }

  /**
   * A new random token for one bridge launch config (256 bits, base64url). It stays valid until
   * {@link revokeToken} or {@link close}; it authenticates one live connection at a time, so a
   * relaunched bridge (Codex restarting the MCP server) can reconnect after the old one closed.
   */
  mintToken(): string {
    const token = randomBytes(32).toString('base64url');
    this.tokens.add({ digest: digest(token) });
    return token;
  }

  /** Revoke a token (its app-server closed) and drop the connection using it. */
  revokeToken(token: string): void {
    const wanted = digest(token);
    for (const state of this.tokens) {
      if (!timingSafeEqual(state.digest, wanted)) continue;
      this.tokens.delete(state);
      state.live?.destroy();
    }
  }

  /** Tell connected Codex clients to re-list tools if the set changed. */
  notifyToolsChanged(): void {
    const listing = JSON.stringify(this.handlers.listTools().map(t => t.name).sort());
    if (listing === this.lastListing) return;
    this.lastListing = listing;
    for (const socket of this.sockets) this.send(socket, { jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
  }

  close(): void {
    for (const socket of this.connections) socket.destroy();
    this.connections.clear();
    this.sockets.clear();
    this.tokens.clear();
    this.server?.close();
    this.server = undefined;
    this.socketPath = undefined;
    if (this.dir) rmSync(this.dir, { recursive: true, force: true });
    this.dir = undefined;
  }

  private reject(socket: Socket, reason: string): void {
    this.options.onRejected?.(reason);
    socket.destroy();
  }

  /** The token state matching the auth line, compared in constant time; undefined if none. */
  private authenticate(line: string): TokenState | undefined {
    let token: unknown;
    try { token = (JSON.parse(line) as Json)?.[MUSKEG_MCP_AUTH_KEY]; } catch { return undefined; }
    if (typeof token !== 'string' || !token) return undefined;
    const presented = digest(token);
    let match: TokenState | undefined;
    // Check every token (no early exit) so timing doesn't reveal which one matched.
    for (const state of this.tokens) if (timingSafeEqual(state.digest, presented)) match = state;
    return match;
  }

  private accept(socket: Socket): void {
    this.connections.add(socket);
    let token: TokenState | undefined;
    let buffer = '';
    const authTimer = setTimeout(() => this.reject(socket, 'no auth line'), AUTH_TIMEOUT_MS);
    authTimer.unref?.();
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      if (socket.destroyed) return;
      buffer += chunk;
      if (!token) {
        const end = buffer.indexOf('\n');
        if (end < 0) {
          if (buffer.length > MAX_AUTH_LINE) this.reject(socket, 'auth line too long');
          return;
        }
        const match = end <= MAX_AUTH_LINE ? this.authenticate(buffer.slice(0, end).trim()) : undefined;
        if (!match) { this.reject(socket, 'missing or wrong token'); return; }
        if (match.live && !match.live.destroyed) { this.reject(socket, 'token already in use'); return; }
        clearTimeout(authTimer);
        token = match;
        match.live = socket;
        this.sockets.add(socket);
        buffer = buffer.slice(end + 1);
      }
      if (buffer.length > MAX_LINE) { socket.destroy(); return; }
      let end: number;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end).trim();
        buffer = buffer.slice(end + 1);
        if (line) void this.dispatch(socket, line);
      }
    });
    const cleanup = () => {
      clearTimeout(authTimer);
      this.connections.delete(socket);
      this.sockets.delete(socket);
      if (token?.live === socket) token.live = undefined;
    };
    socket.on('close', cleanup);
    socket.on('error', cleanup);
  }

  private send(socket: Socket, message: Json): void {
    if (!socket.destroyed) socket.write(`${JSON.stringify(message)}\n`);
  }

  private async dispatch(socket: Socket, line: string): Promise<void> {
    if (!this.sockets.has(socket)) return;
    let message: Json;
    try { message = JSON.parse(line) as Json; } catch { return; }
    const { id, method } = message;
    if (typeof method !== 'string' || id === undefined) return; // notifications (initialized, cancelled)
    const params = (message.params && typeof message.params === 'object' ? message.params : {}) as Json;
    const reply = (result: unknown) => this.send(socket, { jsonrpc: '2.0', id, result });
    try {
      switch (method) {
        case 'initialize':
          this.lastListing = JSON.stringify(this.handlers.listTools().map(t => t.name).sort());
          return reply({
            protocolVersion: typeof params.protocolVersion === 'string' ? params.protocolVersion : '2025-06-18',
            capabilities: { tools: { listChanged: true } },
            serverInfo: { name: MUSKEG_MCP_SERVER_NAME, title: 'Muskeg Hub', version: '1.0.0' },
            instructions: 'Muskeg Hub session tools (session__*) and the user\'s connected sources (<source>__*).',
          });
        case 'ping':
          return reply({});
        case 'tools/list':
          return reply({ tools: this.handlers.listTools() });
        case 'tools/call': {
          const name = typeof params.name === 'string' ? params.name : '';
          const args = (params.arguments && typeof params.arguments === 'object' ? params.arguments : {}) as Record<string, unknown>;
          const meta = (params._meta && typeof params._meta === 'object' && !Array.isArray(params._meta) ? params._meta : undefined) as Record<string, unknown> | undefined;
          const result = await this.handlers.callTool(name, args, meta);
          return reply({ content: [{ type: 'text', text: result.text }], isError: result.isError });
        }
        case 'resources/list':
          return reply({ resources: [] });
        case 'prompts/list':
          return reply({ prompts: [] });
        default:
          return this.send(socket, { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
      }
    } catch (error) {
      this.send(socket, { jsonrpc: '2.0', id, error: { code: -32603, message: error instanceof Error ? error.message : String(error) } });
    }
  }
}
