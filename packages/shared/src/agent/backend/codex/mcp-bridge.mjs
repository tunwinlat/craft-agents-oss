// Stdio ↔ Unix-socket relay. Codex launches this as the `muskeg` MCP server; the Muskeg Hub agent
// serves MCP (newline-delimited JSON-RPC) on the socket. No parsing, no state.
//
// The first line on the socket authenticates the bridge: the token comes from the
// MUSKEG_MCP_SECRET env var (set through the `env` of the `mcp_servers.muskeg` entry), never argv.
// The socket path in argv is not a secret.
import { connect } from 'node:net';

const socketPath = process.argv[2];
// MUSKEG_MCP_SECRET is what the agent sends. A runtime that preloads Muskeg Hub's env aliasing
// (bunfig.toml in a dev checkout, the network interceptor) folds `MUSKEG_*` into `CRAFT_*` and drops
// the MUSKEG key before this line runs, so the legacy name is read too.
const secret = process.env.MUSKEG_MCP_SECRET || process.env.CRAFT_MCP_SECRET;
// Not inherited by anything this process might start.
delete process.env.MUSKEG_MCP_SECRET;
delete process.env.CRAFT_MCP_SECRET;
if (!socketPath || !secret) {
  process.stderr.write('usage: MUSKEG_MCP_SECRET=<token> mcp-bridge.mjs <socket>\n');
  process.exit(2);
}
const socket = connect(socketPath);
// Queued before any stdin data, so it is always the first line the server reads.
socket.write(`${JSON.stringify({ muskeg_mcp_auth: secret })}\n`);
process.stdin.pipe(socket);
socket.pipe(process.stdout);
socket.on('error', () => process.exit(1));
socket.on('close', () => process.exit(0));
process.stdin.on('end', () => socket.end());
