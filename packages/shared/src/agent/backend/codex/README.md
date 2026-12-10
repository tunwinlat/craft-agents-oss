# Native Codex offline fixture turn runner

This is a backend-only pilot. It is not registered with any Craft session, connection, login profile, or service. It must only run on private, synthetic fixtures; it cannot reach a model service or produce a real model answer in this configuration.

## Caller contract

- Call `createCodexFixtureState(absoluteScratchDir)` once per fixture session. Keep the returned path with the caller's session record. Never use a native login directory, real workspace, or sensitive materials. Use an owner-only fixture directory and keep the fixture, scratch area, and staged runtime under trusted operator control for the run. The fixture cannot contain project config, symlinks, hardlinks, or special files.
- Pass `{ enabled: true, executable, fixtureDir, stateDir }` to `startCodexReadOnlyTurn`. Persist the returned `threadId` with `stateDir`. To continue after the process closes, call `resumeCodexReadOnlyTurn(options, threadId)` with the same fixture and runtime version. A missing/mismatched thread is an error, not a new conversation.
- `run(text, onEvent, signal?)` accepts one text-only turn. It emits `text_delta`/`text_complete` only for items with a known root `final_answer` phase, plus `codex_subagent` tool start/result events. Unknown-phase text, reasoning, commentary, raw tool output, and free-form child text are not forwarded. A completed turn is not a guarantee that answer text was emitted.
- `interrupt()` or an abort signal requests root `turn/interrupt` after the matching `turn/started`. `confirmed` means the server reported the root as interrupted, not that native child cancellation was independently observed. If the request fails or no terminal notification arrives, the runner hard-closes. Every outcome closes the dedicated process and clears listeners/timers; call `close()` if abandoning the handle without running it. A disconnect after `turn/start` without a terminal event surfaces at the bounded turn deadline with the current transport. The caller owns durable state retention.

## Offline boundary

Only the digest-pinned official Linux x64 musl executables for 0.175.0 and 0.176.0 are accepted, with no PATH or backend fallback. Use 0.175.0 on WS03: 0.176.0 passes this limited offline smoke but has exhibited SIGILL on WS03's pre-BMI2 CPU in other code paths. The caller selects the exact executable; the runner does not retry another version.

A mandatory Bubblewrap namespace exposes no host home or machine config, mounts the synthetic fixture read-only, and separates PID and network namespaces. Only the dedicated profile is writable on the host, for app-server state. The app-server uses stdio; model traffic is pointed at an unused address in its private namespace. Strict config disables MCP/apps, web search, hooks, and plugins. The runner verifies effective config and an empty MCP inventory, checks the thread-reported read-only/no-network sandbox and fixture working root, and explicitly reasserts `never` approve plus the read-only/no-network sandbox on `turn/start`. It never calls permission-grant, arbitrary tool, or shell RPCs. The Codex config limits native workers to two concurrent threads per session and depth one. The namespace also applies to descendant processes; they cannot acquire host workspace writes or egress from the runner. Bubblewrap/user namespaces, `flock`, and standard Linux system paths must be available; there is no degraded launch if setup fails.

## Verification and limits

Generate wire schemas from either staged official binary with `codex app-server generate-ts --experimental --out DIR` and `codex app-server generate-json-schema --experimental --out DIR`. The requests and notifications used here are checked against 0.176.0 and 0.175.0 output. In particular, the app-server replies to `turn/start` before the turn necessarily accepts interruption, and the status inventory uses `detail: "toolsAndAuthOnly"`.

```sh
CRAFT_TEST_CODEX_0175=/absolute/path/to/0.175.0/vendor/x86_64-unknown-linux-musl/bin/codex \
CRAFT_TEST_CODEX_0176=/absolute/path/to/0.176.0/vendor/x86_64-unknown-linux-musl/bin/codex \
  bun test packages/shared/src/agent/backend/codex
```

With binaries supplied, the smoke covers the real stdio handshake, config and sandbox checks, empty MCP inventory, start/interrupt, exclusive profile use, and restart/resume of a synthetic turn. A separate `codex sandbox` probe inside the same namespace reads a fixture file, confirms a synthetic path outside the mounts is hidden, and checks denial of fixture/profile writes and IPv4/IPv6 socket creation (Python 3 required for this probe). No sign-in, real credentials, network listeners, or live model responses are involved.

Answer streaming and native child lifecycle events are verified only by synthetic protocol fixtures. Successful authenticated turns, model selection, real child spawning, inheritance of the inner Codex sandbox, and whether a cooperative root interruption stops active children still need a separately isolated acceptance test. Do not reuse this offline profile or weaken its boundary to sign in.
