# Native Codex offline fixture turn runner

The offline fixture runner is not registered with any Craft session, connection, login profile, or service. It must only run on private, synthetic fixtures; it cannot reach a model service or produce a real model answer in this configuration.

## Craft session adapter

`NativeCodexAgent` accepts only a host-injected opener. Import `setNativeCodexSessionRuntime` from `@craft-agent/shared/agent/codex` and supply `(options: { resumeThreadId?: string; workspaceRootPath: string; workingDirectory?: string }) => Promise<CodexReadOnlyTurn>`, or pass `undefined` to remove it. `isNativeCodexRuntimeConfigured()` checks only whether one is registered; for a workspace denial the opener can throw `NativeCodexWorkspaceUnavailableError`, which produces a fixed user-facing message. The host must independently authorize the workspace and attest the read-only policy. Neither fixture runner below is a general-workspace runtime.

The adapter passes only the user text to `run` and forwards the bounded stream in one Craft session. No attachments, injected skills or host context, MCP/config, privilege elevation, branching, steering, or auxiliary model calls. A native thread ID is stored as `codex:<threadId>` through `onSdkSessionIdUpdate`; untagged SDK IDs are never resumed. The opener must resume an exact supplied ID or fail. The adapter verifies the returned ID and never retries resume as a new thread. An opener must finish within its own setup deadline: if Stop happens before it resolves, the adapter ends the chat without running the turn, closes any late handle, and does not admit overlapping opens on that agent while waiting.

## Caller contract

- Call `createCodexFixtureState(absoluteScratchDir)` once per fixture session. Keep the returned path with the caller's session record. Never use a native login directory, real workspace, or sensitive materials. Use an owner-only fixture directory and keep the fixture, scratch area, and staged runtime under trusted operator control for the run. The fixture cannot contain project config, symlinks, hardlinks, or special files.
- Pass `{ enabled: true, executable, fixtureDir, stateDir }` to `startCodexReadOnlyTurn`. Persist the returned `threadId` with `stateDir`. To continue after the process closes, call `resumeCodexReadOnlyTurn(options, threadId)` with the same fixture and runtime version. A missing/mismatched thread is an error, not a new conversation.
- `run(text, onEvent, signal?)` accepts one text-only turn. It emits `text_delta`/`text_complete` only for items with a known root `final_answer` phase, plus `codex_subagent` tool start/result events. Unknown-phase text, reasoning, commentary, raw tool output, and free-form child text are not forwarded. A completed turn is not a guarantee that answer text was emitted.
- `interrupt()` or an abort signal requests root `turn/interrupt` after the matching `turn/started`. `confirmed` means the server reported the root as interrupted, not that native child cancellation was independently observed. If the request fails or no terminal notification arrives, the runner hard-closes. Every outcome closes the dedicated process and clears listeners/timers; call `close()` if abandoning the handle without running it. A disconnect without a terminal event fails the turn as a transport error. The caller owns durable state retention.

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

## Signed-fixture containment preflight (still offline)

`verifyCodexSignedFixtureIsolation(absolute0175Executable)` is an internal verification function, not a signed-in runner. It accepts no profile, workspace, prompt, endpoint, or RPC handle. It creates a private disposable fixture and an invalid ChatGPT-shaped `auth.json` under a new scratch directory. It does not read the login pilot, use real credentials, or send `account/read` or `turn/start`. It does not alter the offline runner above.

- The mandatory outer Bubblewrap mount/PID/network isolation mounts only the pinned 0.175.0 executable, exact system Bash/Bubblewrap and loader files, the public system CA bundle, a synthetic resolver file, and the generated fixture/config/auth files. These binds and the outer root are read-only. Codex state is on size-limited temporary mounts; the caller retains no state. The outer proc is PID-namespaced and remains kernel-managed: remounting it read-only prevents nested Bubblewrap from setting up its UID map on WS03. Host environment variables and home paths are not inherited.
- The inner `craft_fixture` profile admits only `:minimal`, `/fixture`, and `/runtime/codex` for reading, and disables network access. Bash and the distro Bubblewrap helper work with only the listed files (no whole `/usr` or `/etc` mounts). The command environment needs the fixed `PATH` for helper discovery; it comes from the cleared outer environment, not the host. The standalone real `codex sandbox` test proves that a descendant shell can read the fixture but cannot open the fake auth file, write the fixture or config, or create IPv4/IPv6 sockets (`EPERM`, not merely a failed connection). The outer positive control can read the fake marker. Both probes also check that the runtime, helpers, resolver and CA bundle are not writable and an unmounted synthetic host marker is hidden.
- An independent real app-server check attests the exact generated user config and empty system layer, an idle ephemeral root with the named profile and no parent/fork/attachment, an exact local fixture root, `never` approvals, read-only/no-network legacy projection, no loaded instructions, and empty MCP inventory. Provenance uses the pinned experimental wire fields; the legacy sandbox enum alone cannot attest restricted read paths. No turn or native subagent is started. The shell descendant proves OS-process inheritance for that command, not Codex worker-policy inheritance, in-turn tool behavior, native streaming or worker cancellation. Existing synthetic orchestration tests are not evidence of those native behaviors.

Run the real preflight and the existing offline regressions on WS03-compatible Linux x64 with Bubblewrap/user namespaces and the listed system paths:

```sh
CRAFT_TEST_CODEX_0175=/absolute/path/to/0.175.0/vendor/x86_64-unknown-linux-musl/bin/codex \
  bun test packages/shared/src/agent/backend/codex
```

The preflight remains offline. 0.175.0 attempted ChatGPT model discovery during offline startup/thread creation with fake auth, and even `account/read` with `refreshToken: false` can attempt workspace routing. Do not attach sign-in state to the preflight.

## Private signed staging beta

`openSignedCodexPilotTurn({ executable, profileDir, fixtureDir, resumeThreadId? })` is exported from `@craft-agent/shared/agent/codex` for the private server-side staging route only. It is not a registered backend or a general workspace tool. Pass trusted operator paths: the pinned 0.175.0 Linux x64 executable, a dedicated owner-only synthetic fixture tree, and a dedicated owner-only caller-managed Codex profile containing a private ordinary `auth.json` from Codex's ChatGPT sign-in. Keep the paths stable and serialize account actions and turns for that profile. Retain the exact returned root ID to resume; an unavailable or unverifiable root fails without creating a replacement.

- The outer Bubblewrap namespace is a mandatory mount/PID boundary with clean env, exact executable/loader/Bash/Bubblewrap/DNS/TLS files, no host home, and a read-only `/fixture`. Only the pinned trusted app-server uses the **host network** for OpenAI traffic; this beta does not add an egress proxy. The caller's dedicated profile is the sole writable host mount, exclusively locked while the app-server runs, so Codex can persist state and rotate its own credentials. The runner checks profile and auth metadata only. It masks Codex-managed `skills`, `.tmp` and `tmp` with fresh bounded mounts, with `skills` read-only and empty. The generated config masks `/profile/config.toml` with a read-only bind; Bubblewrap may create an empty mount point on disk if that file does not already exist.
- Every open first probes the same boundary with an anonymous synthetic profile, checking that a descendant shell cannot open the auth marker, write the fixture or profile, or create IPv4 or IPv6 sockets despite the shared outer network. The runner then verifies exact config layers, the `craft_fixture` named profile, a read-only/no-network sandbox and exact local `/fixture` root on start or resume, and empty MCP inventory. It reasserts the named profile and exact roots on `turn/start`, never replaces it with the broader legacy sandbox, never grants a tool approval, and does not expose shell/account/config RPCs. Apps, plugins, MCP, hooks and web search are disabled. Native worker capacity remains two at depth one.
- `run` is one-shot with a 120-second deadline and the same safe final-answer and native subagent event projection as the offline runner. Interrupt requests have a bounded hard stop, and `close()` abandons unused handles. Setup and run failures are sanitized; a completed status is not a guarantee that an answer was projected.

The 0.175.0 credential-free suite verifies the host-network launch shape using the standalone sandbox and disconnected stdio config/root attestation. It does not run an authenticated turn. Live default-model streaming, credential rotation, real native worker inheritance/spawn/wait and cooperative cancellation are staging acceptance checks, not established by the anonymous suite.
