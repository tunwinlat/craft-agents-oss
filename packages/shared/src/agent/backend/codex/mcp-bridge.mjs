// Stdio ↔ Unix-socket relay. Codex launches this as the `craft` MCP server; the Craft agent
// serves MCP (newline-delimited JSON-RPC) on the socket. No parsing, no state.
import { connect } from 'node:net';

const socketPath = process.argv[2];
if (!socketPath) {
  process.stderr.write('usage: mcp-bridge.mjs <socket>\n');
  process.exit(2);
}
const socket = connect(socketPath);
process.stdin.pipe(socket);
socket.pipe(process.stdout);
socket.on('error', () => process.exit(1));
socket.on('close', () => process.exit(0));
process.stdin.on('end', () => socket.end());
