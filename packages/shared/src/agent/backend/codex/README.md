# Native Codex session backend

The production Codex provider uses the bundled app-server runtime and a Craft-owned profile. `NativeCodexAgent` receives its session runtime from the host, which authorizes workspace access and handles session lifecycle. Device login, event mapping, MCP bridging, and runtime resolution are part of this provider.

## Permission modes

`codexPolicy` (in `native-codex-agent.ts`) maps Craft's modes to Codex turn settings:

| Craft mode | Sandbox | Network | Approval policy | Env profile |
|---|---|---|---|---|
| Explore | `readOnly` | off | `untrusted` | restricted (allowlist) |
| Ask / Guarded | `workspaceWrite`: plans, data, private TMPDIR; `/tmp` and `$TMPDIR` excluded | on | `untrusted` | standard |
| Execute | `dangerFullAccess` | on | `on-request` | standard |

- **Craft's `authorize()` is the gate.** Under `untrusted`, Codex escalates every command (`ls` included) as `item/commandExecution/requestApproval` and every patch as `item/fileChange/requestApproval`. `authorize()` applies the live mode: Explore's validator, Ask's prompt, or Guarded's risk check.
- If the sandbox denies an approved action, Codex reruns it **outside** the sandbox without asking again. The sandbox only constrains actions Craft has not approved. Ask/Guarded keep the network on because turning it off would protect nothing.
- **Shell commands** arrive as `<login shell> -lc '<script>'`. The login shell comes from the passwd entry, so it is often zsh. `command-unwrap.ts` extracts the script with a strict POSIX splitter, so Craft judges the script itself. For zsh, scripts containing `(`, a backtick, `${`, `$~`, `$=` or `$^` are not unwrapped. Ambiguous input stays wrapped: Explore refuses it and Ask shows it in full.
- **File changes** are authorized per path, including rename targets (`kind.move_path`). Relative paths are declined. `grantRoot` requests are declined outside Execute.
- `item/permissions/requestApproval`, `writeStdin` approvals, and (in Explore) approvals with `additionalPermissions` are declined outside Execute.
- **Project trust:** every `thread/start`, `thread/resume` and `thread/fork` sends `config.projects = { [cwd]: { trust_level: 'untrusted' }, [realpath(cwd)]: … }` (nested objects). Codex therefore never auto-trusts the project or loads its `.codex` config, rules or hooks. Rules files in the profile other than `craft.rules` are moved to `rules.quarantine/` at setup and before each app-server start.
- **Env:** the restricted env (Explore and short-lived helper runtimes) is an allowlist. It has no `SSH_AUTH_SOCK`, `DBUS_SESSION_BUS_ADDRESS`, `XDG_RUNTIME_DIR`, `DISPLAY`/`WAYLAND_DISPLAY`, or `GIT_*`. The app-server restarts between turns when the env profile or cwd changes, and the thread resumes.
- Each app-server gets a private `TMPDIR` (`$TMPDIR/craft-codex-XXXX`, mode 0700). It is removed when that runtime closes.
- **cwd:** the session's working directory, unless it is the temp dir, or the workspace root, Craft's config dir, the Codex profile, the home dir, or an ancestor of any of them. In those cases it falls back to the session folder.
- **Mid-turn mode change:** moving to a lower mode denies open prompts and cleans background terminals. A turn started in Execute is stopped, and its app-server and sub-agents are closed. Otherwise Craft checks the rest of the turn under the new mode, and the Codex sandbox follows from the next message. Both cases show an `info` notice.
- `setup.ts` profile rules turn deletions (`rm`, `git clean`, `xargs rm`, `shred`, `unlink`, `rmdir`) into approval requests, so Execute can run them. Ask/Guarded do not depend on these rules.
- **Explore's "network off" is best-effort.** If an approved command hits a sandbox denial, Codex reruns it unsandboxed, network included. `authorize()` is the gate, and Explore approves only what its read-only validator allows.
- **Stopping an Execute turn** closes the app-server and its process group. Processes the turn started with `setsid` or `nohup`, or that otherwise detached, may keep running.
- **Rules at every app-server start:** symlinks and other non-regular entries in `rules/` (including a symlinked `craft.rules`) are quarantined, and `craft.rules` is rewritten if its content changed.
- **Unwrapping** happens only for an absolute shell path in `/bin`, `/usr/bin`, `/usr/local/bin`, or the login shell's directory. A relative `./zsh` stays wrapped.
- **Not handled here:** the profile's `config.toml` is not rewritten. Craft's shared read-only classifier has known gaps that affect every backend; they are tracked separately.

## Craft MCP socket

Craft's session and source tools reach Codex as the `craft` MCP server: Codex launches `mcp-bridge.mjs`, which relays stdio to a per-agent Unix socket served by `CraftCodexMcpServer` (`mcp-server.ts`).

- **Location:** `<Craft config dir>/run/m-XXXXXX/s`. `run/` and each `m-XXXXXX/` are mode 0700 and owned by the user; `m-XXXXXX/` is removed when the agent stops. If that path is too long for a Unix socket (107 bytes on Linux, 103 on macOS) it uses `$XDG_RUNTIME_DIR/craft-agent/`, and as a last resort the system temp dir (with a warning).
- **Token:** every connection must first send `{"craft_mcp_auth":"<token>"}\n`. A missing, wrong or other server's token closes the connection before any MCP request is served. Tokens are 256-bit random, compared in constant time, minted for each `thread/start` / `resume` / `fork` request and revoked when that app-server closes. A token serves one live connection at a time; a relaunched bridge can reconnect once the old connection closed.
- **Not in argv:** the token reaches the bridge as `CRAFT_MCP_SECRET` in the `env` of the `mcp_servers.craft` entry. Craft sends that entry to the app-server over JSON-RPC (the `config` param), never as `-c` CLI args, so it is in no process's argv and not in the app-server's own env (Codex shells don't inherit it). The bridge's argv carries only the socket path.
- **Sandbox reach (Codex 0.177.1, Linux bubblewrap, checked by hand):** the socket dir is never a writable root or the cwd, so sandboxed commands can't create or replace anything in it. The sandbox has its own PID namespace, so it can't read the bridge's `/proc/<pid>/environ`. Explore (`readOnly`, no network) can't `connect()` to the socket at all (`EPERM`). Ask/Guarded (`workspaceWrite` with network) **can** `connect()` if they know the path; the token is what keeps them out. Execute has no sandbox.
- **Residual risk:** an unsandboxed process of the same user (an Execute shell, any other local program) can read the bridge's `/proc/<pid>/environ`. While the bridge is connected the token is useless to it (one live connection per token), but it could kill the bridge and reconnect with the token before the app-server closes. Same-user unsandboxed code is outside this boundary anyway.

