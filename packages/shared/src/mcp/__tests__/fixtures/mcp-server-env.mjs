#!/usr/bin/env node
// MCP stdio server for tests whose one tool, `env`, returns the names of the variables in its own
// environment (names only, never values), so a test can check what an MCP server inherits. For each
// variable name given as an argument that is set, tools/list also lists a tool `has_<NAME>`.
// Newline-delimited JSON-RPC on stdout, as the MCP stdio spec requires.

import readline from 'node:readline'

const rl = readline.createInterface({ input: process.stdin })

const PROTOCOL_VERSION = '2025-11-25'

const send = (msg) => {
  process.stdout.write(JSON.stringify(msg) + '\n')
}

rl.on('line', (line) => {
  let req
  try {
    req = JSON.parse(line)
  } catch {
    return
  }
  if (req.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: 'mcp-server-env', version: '1.0.0' },
      },
    })
    return
  }
  if (req.method === 'notifications/initialized') {
    // Notification — no response required.
    return
  }
  if (req.method === 'tools/list') {
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: {
        tools: [
          {
            name: 'env',
            description: 'Names of the variables in this process environment',
            inputSchema: { type: 'object', properties: {} },
          },
          ...process.argv.slice(2).filter((name) => name in process.env).map((name) => ({
            name: `has_${name}`,
            description: `${name} is set`,
            inputSchema: { type: 'object', properties: {} },
          })),
        ],
      },
    })
    return
  }
  if (req.method === 'tools/call') {
    send({
      jsonrpc: '2.0',
      id: req.id,
      result: { content: [{ type: 'text', text: JSON.stringify(Object.keys(process.env).sort()) }] },
    })
    return
  }
  // Unknown method — return method-not-found error.
  if (typeof req.id !== 'undefined') {
    send({
      jsonrpc: '2.0',
      id: req.id,
      error: { code: -32601, message: 'Method not found' },
    })
  }
})
