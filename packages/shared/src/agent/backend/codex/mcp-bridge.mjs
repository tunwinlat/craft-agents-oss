// Stdio ↔ Unix-socket relay. Codex launches this as the `craft` MCP server; the Craft agent
// serves MCP (newline-delimited JSON-RPC) on the socket. No parsing, no state.
//
// The first line on the socket authenticates the bridge: the token comes from the
// CRAFT_MCP_SECRET env var (set through the `env` of the `mcp_servers.craft` entry), never argv.
// The socket path in argv is not a secret.
import { connect } from 'node:net';

const socketPath = process.argv[2];
const secret = process.env.CRAFT_MCP_SECRET;
// Not inherited by anything this process might start.
delete process.env.CRAFT_MCP_SECRET;
if (!socketPath || !secret) {
  process.stderr.write('usage: CRAFT_MCP_SECRET=<token> mcp-bridge.mjs <socket>\n');
  process.exit(2);
}
const socket = connect(socketPath);
// Queued before any stdin data, so it is always the first line the server reads.
socket.write(`${JSON.stringify({ craft_mcp_auth: secret })}\n`);
process.stdin.pipe(socket);
socket.pipe(process.stdout);
socket.on('error', () => process.exit(1));
socket.on('close', () => process.exit(0));
process.stdin.on('end', () => socket.end());
