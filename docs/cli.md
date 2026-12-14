# muskeg-cli — CLI Reference

Terminal client for the Muskeg Hub server. Connects over WebSocket (`ws://` or `wss://`) to a running headless server.

`craft-cli` is kept as an alias of `muskeg-cli` (same entry point), so existing scripts keep working.

## Prerequisites

- [Bun](https://bun.sh/) runtime installed
- For `run` and `--validate-server`: an API key via `--api-key`, `$LLM_API_KEY`, or a provider-specific env var (e.g., `$ANTHROPIC_API_KEY`)
- For all other commands: a running Muskeg Hub headless server with URL and token

## Installation

```bash
# Clone the repository
git clone https://github.com/tunwinlat/muskeg-hub.git
cd muskeg-hub

# Install dependencies
bun install

# Option A: Run directly
bun run apps/cli/src/index.ts <command>

# Option B: Link globally (adds muskeg-cli, and the craft-cli alias, to PATH)
cd apps/cli && bun link
muskeg-cli <command>
```

### Quick Start

The fastest way to try it out — no server setup needed:

```bash
# Self-contained run (spawns a server automatically)
ANTHROPIC_API_KEY=sk-... bun run apps/cli/src/index.ts run "Hello, world!"
```

## Connection Options

| Flag | Env var | Default | Description |
|------|---------|---------|-------------|
| `--url <ws[s]://...>` | `CRAFT_SERVER_URL` (or `MUSKEG_SERVER_URL`) | — | Server WebSocket URL |
| `--token <secret>` | `CRAFT_SERVER_TOKEN` (or `MUSKEG_SERVER_TOKEN`) | — | Authentication token |
| `--workspace <id>` | — | auto-detect | Workspace ID |
| `--timeout <ms>` | — | `10000` | Request timeout |
| `--tls-ca <path>` | `CRAFT_TLS_CA` (or `MUSKEG_TLS_CA`) | — | Custom CA cert for self-signed TLS |
| `--json` | — | `false` | Raw JSON output for scripting |
| `--send-timeout <ms>` | — | `300000` | Timeout for `send` command (5 min) |

Flags take precedence over environment variables. Every `CRAFT_<X>` variable can also be given as `MUSKEG_<X>`; when both are set, `CRAFT_<X>` wins and a warning names the ignored key. If `--workspace` is omitted, the CLI auto-detects the first available workspace.

## Commands

### Info & Health

```bash
muskeg-cli ping              # Verify connectivity (clientId + latency)
muskeg-cli health            # Check credential store health
muskeg-cli versions          # Show server runtime versions
```

### Resource Listing

```bash
muskeg-cli workspaces        # List all workspaces
muskeg-cli sessions          # List sessions in workspace
muskeg-cli connections       # List LLM connections
muskeg-cli sources           # List configured sources
```

### Session Operations

```bash
muskeg-cli session create [--name <n>] [--mode <m>]  # Create session
muskeg-cli session messages <id>                       # Print message history
muskeg-cli session delete <id>                         # Delete session
muskeg-cli cancel <id>                                 # Cancel processing
```

### Send Message (Streaming)

```bash
# Send a message and stream the AI response in real time
muskeg-cli send <session-id> <message>

# Pipe text from stdin
echo "Summarize this file" | muskeg-cli send <session-id>

# Read from stdin explicitly
cat document.txt | muskeg-cli send <session-id> --stdin
```

The `send` command subscribes to session events and streams them to stdout:
- `text_delta` — text streamed inline
- `tool_start` — `[tool: name]` marker
- `tool_result` — tool output (truncated to 200 chars)
- `error` — printed to stderr, exit code 1
- `complete` — exit code 0
- `interrupted` — exit code 130

### Power User

```bash
# Raw RPC call — send any channel with JSON args
muskeg-cli invoke <channel> [json-args...]

# Subscribe to push events (Ctrl+C to stop)
muskeg-cli listen <channel>
```

Examples:
```bash
muskeg-cli invoke system:homeDir
muskeg-cli invoke sessions:get '"workspace-123"'
muskeg-cli listen session:event
```

### Run (Self-Contained)

```bash
muskeg-cli run <prompt>
muskeg-cli run --workspace-dir ./project --source github "List open PRs"
```

The `run` command is fully self-contained — it spawns a headless server, creates a session, sends the prompt, streams the response, and exits. No separate server setup needed. An API key is resolved from `--api-key`, `$LLM_API_KEY`, or a provider-specific env var (e.g., `$ANTHROPIC_API_KEY`, `$OPENAI_API_KEY`).

| Flag | Default | Description |
|------|---------|-------------|
| `--workspace-dir <path>` | — | Register a workspace directory before running |
| `--source <slug>` | — | Enable a source (repeatable) |
| `--output-format <fmt>` | `text` | Output format: `text` or `stream-json` |
| `--mode <mode>` | `allow-all` | Permission mode for the session |
| `--no-cleanup` | `false` | Skip session deletion on exit |
| `--server-entry <path>` | — | Custom server entry point |

**LLM Configuration:**

| Flag | Env Fallback | Default | Description |
|------|-------------|---------|-------------|
| `--provider <name>` | `LLM_PROVIDER` | `anthropic` | Provider: `anthropic`, `openai`, `google`, `openrouter`, `groq`, `mistral`, `xai`, etc. |
| `--model <id>` | `LLM_MODEL` | (provider default) | Model ID (e.g., `claude-sonnet-4-5-20250929`, `gpt-4o`, `gemini-2.0-flash`) |
| `--api-key <key>` | `LLM_API_KEY` | (provider env) | API key — also checks provider-specific vars like `$OPENAI_API_KEY` |
| `--base-url <url>` | `LLM_BASE_URL` | — | Custom endpoint for proxies, OpenRouter, or self-hosted models |

```bash
# Multi-provider examples
muskeg-cli run --provider openai --model gpt-4o "Summarize this repo"
GOOGLE_API_KEY=... muskeg-cli run --provider google --model gemini-2.0-flash "Hello"
muskeg-cli run --provider anthropic --base-url https://openrouter.ai/api/v1 --api-key $OR_KEY "Hello"
```

Prompt can also be piped via stdin:
```bash
echo "Summarize this file" | muskeg-cli run
cat error.log | muskeg-cli run "What's causing these errors?"
```

### Validate Server

```bash
# Against a running server
muskeg-cli --validate-server --url ws://127.0.0.1:9100 --token <token>

# Self-contained (auto-spawns a server)
muskeg-cli --validate-server
```

When no `--url` is provided, `--validate-server` automatically spawns a local headless server (same as the `run` command), runs the validation, and shuts it down.

Runs a 21-step integration test covering the full server lifecycle including source and skill creation:

1. Connect + handshake
2. `credentials:healthCheck`
3. `system:versions`
4. `system:homeDir`
5. `workspaces:get`
6. `sessions:get`
7. `LLM_Connection:list`
8. `sources:get`
9. `sessions:create` (temporary `__cli-validate-*` session)
10. `sessions:getMessages`
11. Send message + stream (text response)
12. Send message + tool use (Bash tool)
13. `sources:create` (temporary Cat Facts API source)
14. Send + source mention (uses the created source)
15. Send + skill create (writes SKILL.md via Bash)
16. `skills:get` (verify skill appears)
17. Send + skill mention (invokes the created skill)
18. `skills:delete` (cleanup)
19. `sources:delete` (cleanup)
20. `sessions:delete` (cleanup)
21. Disconnect

**Note:** This test mutates workspace state — it creates and deletes a temporary session, source, and skill. All resources are cleaned up on completion. Continues on failure and reports a summary. Use `--json` for machine-readable output.

## Scripting Patterns

```bash
# Get workspace IDs
WORKSPACES=$(muskeg-cli --json workspaces | jq -r '.[].id')

# Count sessions per workspace
for ws in $WORKSPACES; do
  COUNT=$(muskeg-cli --json --workspace "$ws" sessions | jq length)
  echo "$ws: $COUNT sessions"
done

# Create a session and capture its ID
SESSION_ID=$(muskeg-cli --json session create --name "CI Run" | jq -r '.id')

# Send a message and wait for completion
muskeg-cli send "$SESSION_ID" "Run the test suite and report results"

# Clean up
muskeg-cli session delete "$SESSION_ID"
```

## TLS / wss://

For remote servers with TLS:

```bash
# Trusted certificate (Let's Encrypt, etc.)
muskeg-cli --url wss://server.example.com:9100 ping

# Self-signed certificate
muskeg-cli --url wss://server.example.com:9100 --tls-ca /path/to/ca.pem ping
```

The `--tls-ca` flag sets `NODE_EXTRA_CA_CERTS` before connecting. You can also set `CRAFT_TLS_CA` in your environment.

## Troubleshooting

| Symptom | Cause | Fix |
|---------|-------|-----|
| `Connection timeout` | Server not running or unreachable | Check server is started, verify URL |
| `AUTH_FAILED` | Wrong token | Check `CRAFT_SERVER_TOKEN` matches server |
| `PROTOCOL_VERSION_UNSUPPORTED` | Version mismatch | Update CLI and server to same version |
| `WebSocket connection error` | Network issue or TLS problem | For self-signed certs, use `--tls-ca` |
| `No workspace available` | Workspace not yet created | Create one via desktop app or API |
