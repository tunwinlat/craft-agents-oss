import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * A per-session MCP server that gives Codex Craft's session and source tools. Codex launches
 * `mcp-bridge.mjs`, which relays stdio to this Unix socket. Unlike thread-start dynamic tools,
 * the list can change mid-thread (`notifications/tools/list_changed`), so sources enabled later
 * appear as real tools.
 */

/** Codex shows MCP server `craft` tool `x` as `mcp__craft__x`. */
export const CRAFT_MCP_SERVER_NAME = 'craft';
export const CRAFT_MCP_BRIDGE_PATH = fileURLToPath(new URL('./mcp-bridge.mjs', import.meta.url));

export interface CraftMcpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface CraftMcpHandlers {
  listTools(): CraftMcpTool[];
  callTool(name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }>;
}

/** Craft `mcp__linear__list_issues` ↔ MCP tool `linear__list_issues` (Codex: `mcp__craft__linear__list_issues`). */
export function toCraftMcpToolName(craftName: string): string {
  return craftName.startsWith('mcp__') ? craftName.slice('mcp__'.length) : craftName;
}

export function fromCraftMcpToolName(mcpName: string): string {
  return mcpName.startsWith('mcp__') ? mcpName : `mcp__${mcpName}`;
}

type Json = Record<string, unknown>;
const MAX_LINE = 16 * 1024 * 1024;

export class CraftCodexMcpServer {
  private server?: Server;
  private dir?: string;
  private socketPath?: string;
  private readonly sockets = new Set<Socket>();
  private lastListing = '';

  constructor(private readonly handlers: CraftMcpHandlers) {}

  /** Start listening (idempotent). Returns the socket path for the bridge. */
  async start(): Promise<string> {
    if (this.socketPath) return this.socketPath;
    // Short private path: Unix socket paths are limited to ~100 bytes.
    this.dir = mkdtempSync(join(tmpdir(), 'craft-mcp-'));
    const socketPath = join(this.dir, 's');
    const server = createServer(socket => this.accept(socket));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, () => { server.off('error', reject); resolve(); });
    });
    this.server = server;
    this.socketPath = socketPath;
    return socketPath;
  }

  /** Tell connected Codex clients to re-list tools if the set changed. */
  notifyToolsChanged(): void {
    const listing = JSON.stringify(this.handlers.listTools().map(t => t.name).sort());
    if (listing === this.lastListing) return;
    this.lastListing = listing;
    for (const socket of this.sockets) this.send(socket, { jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
  }

  close(): void {
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    this.server?.close();
    this.server = undefined;
    this.socketPath = undefined;
    if (this.dir) rmSync(this.dir, { recursive: true, force: true });
    this.dir = undefined;
  }

  private accept(socket: Socket): void {
    this.sockets.add(socket);
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      if (buffer.length > MAX_LINE) { socket.destroy(); return; }
      let end: number;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end).trim();
        buffer = buffer.slice(end + 1);
        if (line) void this.dispatch(socket, line);
      }
    });
    socket.on('close', () => this.sockets.delete(socket));
    socket.on('error', () => this.sockets.delete(socket));
  }

  private send(socket: Socket, message: Json): void {
    if (!socket.destroyed) socket.write(`${JSON.stringify(message)}\n`);
  }

  private async dispatch(socket: Socket, line: string): Promise<void> {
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
            serverInfo: { name: 'craft', title: 'Craft Agents', version: '1.0.0' },
            instructions: 'Craft session tools (session__*) and the user\'s connected sources (<source>__*).',
          });
        case 'ping':
          return reply({});
        case 'tools/list':
          return reply({ tools: this.handlers.listTools() });
        case 'tools/call': {
          const name = typeof params.name === 'string' ? params.name : '';
          const args = (params.arguments && typeof params.arguments === 'object' ? params.arguments : {}) as Record<string, unknown>;
          const result = await this.handlers.callTool(name, args);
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
