# Native Codex session backend

The production Codex provider uses the bundled app-server runtime and a Craft-owned profile. `NativeCodexAgent` receives its session runtime from the host, which authorizes workspace access and handles session lifecycle. Device login, event mapping, MCP bridging, and runtime resolution are part of this provider.

## Permission modes

`codexPolicy` (in `native-codex-agent.ts`) maps Craft's modes to Codex 0.177.1 **permission profiles**. `codexPermissionProfiles` defines them on every `thread/start` / `resume` / `fork` (`config.permissions`, `config.default_permissions`, and the `permissions` field). Each `turn/start` selects one:

| Craft mode | Profile | Read | Write | Network | Approval policy | Env profile |
|---|---|---|---|---|---|---|
| Explore | `craft-explore` | everything except the protected paths | plans, data, private TMPDIR | off | `granular` (see below) | restricted (allowlist) |
| Ask / Guarded | `craft-workspace` | everything except the protected paths | cwd, plans, data, private TMPDIR (never `/tmp` or the shared `$TMPDIR`) | on | `untrusted` | standard |
| Execute | `:danger-full-access` (turns: `sandboxPolicy: dangerFullAccess`) | everything | everything | on | `on-request` | standard |

- **Ask/Guarded: Craft's `authorize()` is the gate.** Under `untrusted`, Codex escalates every command (`ls` included) as `item/commandExecution/requestApproval` and every patch as `item/fileChange/requestApproval`. `authorize()` applies the live mode: Ask's prompt or Guarded's risk check.
- **Explore: the sandbox is the gate, and it can't be widened.** Explore uses `CODEX_EXPLORE_APPROVAL_POLICY`, the 0.177.1 `granular` policy with `sandbox_approval`, `rules`, `request_permissions` and `skill_approval` false, and `mcp_elicitations` true.
  - Commands and patches run in `craft-explore` without asking Craft: read everything except the protected paths, write only plans/data/private TMPDIR, no network, a private PID namespace, and no Unix sockets.
  - Codex refuses a `require_escalated` request itself ("you cannot ask for escalated permissions…"). It also refuses `craft.rules` prompts (`rm` …), permission requests and patches outside the writable roots.
  - Only MCP elicitations reach Craft, which accepts them for its own `craft` server.
  - Why not `untrusted`: there an escalated request looks exactly like an ordinary one (same `kind`, no `additionalPermissions`, same decisions; only the model's `reason` differs). If Craft's validator approved one, the command lost the write limit. 0.177.1 has no policy that both asks about every command and refuses escalation.
  - Consequence: Craft's Explore validator no longer judges Codex shell commands. A command it would have declined now runs and fails in the sandbox instead (checked live: escalated `$HOME`/project writes refused, plain `$HOME` write `Read-only file system`, `rm` refused by the rule, `curl` no network, docker socket `EPERM`).
- **Approved commands still run in the profile's sandbox.** This changed with profiles. Under the old `sandbox` / `sandboxPolicy` settings, Codex ran an approved command unsandboxed; that was checked live with 0.177.1, where an approved `touch` succeeded inside a `readOnly` sandbox. In Ask/Guarded, a command the model sends with `sandbox_permissions: "require_escalated"` is approved again by Craft (Explore refuses escalation, above). It then loses the profile's write and network limits, but **keeps the deny entries** and still runs in bubblewrap (no_new_privs). So in Ask/Guarded, an approved install that writes outside cwd/plans/data/TMPDIR, an approved `git init`/`git commit` (Codex keeps `.git` read-only inside writable roots), or anything needing `sudo` needs an escalated rerun, and `sudo` fails even then. Use Execute for `sudo`.
- **Execute stays unsandboxed.** Any sandboxed profile, even with full write and network and only deny entries, sets no_new_privs, so `sudo` fails ("no new privileges flag is set"; checked live). `":root" = "write"` is rejected by bubblewrap in 0.177.1 (`Can't create file /.git`). Execute is the explicit no-protection mode: its commands can read Craft's secrets. Its turns use the legacy `sandboxPolicy: dangerFullAccess`, because switching a profile thread to `:danger-full-access` through `permissions` fails the turn in 0.177.1 (its AGENTS.md loader tries to mount over `/.git`). A later turn with `permissions` restores the profile; checked live, Explore → Execute → Explore in one thread.
- **Fail closed:** Codex reports the applied profile (`activePermissionProfile`) on thread start/resume/fork. If it isn't the one Craft asked for, no turn runs. That happens, for example, when a `sandbox_mode` in a config file makes Codex fall back to the old settings.
- **Network:** Explore's profile has no network, enforced for approved commands too (`curl` → `Could not resolve host`). Ask/Guarded keep it on: 0.177.1 offers no per-command network grant the model can use here (the exec tool's `sandbox_permissions` is only `use_default` / `require_escalated`), and with network off approved installs and pushes would fail. Deny-read, not network-off, is what keeps the credential in.
- **Sub-agents** spawned by a turn inherit the thread's profile (checked live: a sub-agent's `cat` of a denied file is refused, and its approvals reach Craft).
- **Shell commands** arrive as `<login shell> -lc '<script>'`. The login shell comes from the passwd entry, so it is often zsh. `command-unwrap.ts` extracts the script with a strict POSIX splitter, so Craft judges the script itself. For zsh, scripts containing `(`, a backtick, `${`, `$~`, `$=` or `$^` are not unwrapped. Ambiguous input stays wrapped: Explore refuses it and Ask shows it in full.
- **File changes** are authorized per path, including rename targets (`kind.move_path`). Relative paths are declined. `grantRoot` requests are declined outside Execute.
- `item/permissions/requestApproval`, `writeStdin` approvals, and (in Explore) approvals with `additionalPermissions` are declined outside Execute.
- **Project trust:** every `thread/start`, `thread/resume` and `thread/fork` sends `config.projects = { [cwd]: { trust_level: 'untrusted' }, [realpath(cwd)]: … }` (nested objects). Codex therefore never auto-trusts the project or loads its `.codex` config, rules or hooks. Rules files in the profile other than `craft.rules` are moved to `rules.quarantine/` at setup and before each app-server start.
- **Env:** the restricted env (Explore and short-lived helper runtimes) is an allowlist. It has no `SSH_AUTH_SOCK`, `DBUS_SESSION_BUS_ADDRESS`, `XDG_RUNTIME_DIR`, `DISPLAY`/`WAYLAND_DISPLAY`, or `GIT_*`. The app-server restarts between turns when the env profile or cwd changes, and the thread resumes.
- Each app-server gets a private `TMPDIR` (`$TMPDIR/craft-codex-XXXX`, mode 0700). It is removed when that runtime closes.
- **cwd:** the session's working directory, unless it is the temp dir, or the workspace root, Craft's config dir, the Codex profile, the home dir, or an ancestor of any of them. In those cases it falls back to the session folder.
- **Mid-turn mode change:** moving to a lower mode denies open prompts and cleans background terminals. A turn started in Execute is stopped, and its app-server and sub-agents are closed. Otherwise Craft checks the rest of the turn under the new mode, and the Codex sandbox follows from the next message. Both cases show an `info` notice.
- `setup.ts` profile rules turn deletions (`rm`, `git clean`, `xargs rm`, `shred`, `unlink`, `rmdir`) into approval requests, so Execute can run them. Ask/Guarded do not depend on these rules.
- **Stopping an Execute turn** closes the app-server and its process group. Processes the turn started with `setsid` or `nohup`, or that otherwise detached, may keep running.
- **Rules at every app-server start:** symlinks and other non-regular entries in `rules/` (including a symlinked `craft.rules`) are quarantined, and `craft.rules` is rewritten if its content changed.
- **Unwrapping** happens only for an absolute shell path in `/bin`, `/usr/bin`, `/usr/local/bin`, or the login shell's directory. A relative `./zsh` stays wrapped.
- **Not handled here:** the profile's `config.toml` is not rewritten. Craft's shared read-only classifier has known gaps that affect every backend; they are tracked separately.

## Craft MCP socket

Craft's session and source tools reach Codex as the `craft` MCP server: Codex launches `mcp-bridge.mjs`, which relays stdio to a per-agent Unix socket served by `CraftCodexMcpServer` (`mcp-server.ts`).

- **Location:** `<Craft config dir>/run/m-XXXXXX/s`. `run/` and each `m-XXXXXX/` are mode 0700 and owned by the user; `m-XXXXXX/` is removed when the agent stops. If that path is too long for a Unix socket (107 bytes on Linux, 103 on macOS) it uses `$XDG_RUNTIME_DIR/craft-agent/`, and as a last resort the system temp dir (with a warning).
- **Token:** every connection must first send `{"craft_mcp_auth":"<token>"}\n`. A missing, wrong or other server's token closes the connection before any MCP request is served. Tokens are 256-bit random, compared in constant time, minted for each `thread/start` / `resume` / `fork` request and revoked when that app-server closes. A token serves one live connection at a time; a relaunched bridge can reconnect once the old connection closed.
- **Not in argv:** the token reaches the bridge as `CRAFT_MCP_SECRET` in the `env` of the `mcp_servers.craft` entry. Craft sends that entry to the app-server over JSON-RPC (the `config` param), never as `-c` CLI args, so it is in no process's argv and not in the app-server's own env (Codex shells don't inherit it). The bridge's argv carries only the socket path.
- **Sandbox reach (Codex 0.177.1, Linux bubblewrap, checked by hand):** the socket dir is never a writable root or the cwd, so sandboxed commands can't create or replace anything in it. The sandbox has its own PID namespace, so it can't read the bridge's `/proc/<pid>/environ`. The default location `<Craft config dir>/run/…` is a protected path, so no Explore, Ask or Guarded command can even reach it. In Explore (no network) `connect()` is refused anywhere (`EPERM`). Only the fallback locations are reachable from Ask/Guarded, if a command knows the path: the system temp dir, and `$XDG_RUNTIME_DIR/craft-agent/` unless `/run/user/<uid>` is denied. There the token is what keeps them out. Execute has no sandbox.
- **Residual risk:** an unsandboxed process of the same user (an Execute shell, any other local program) can read the bridge's `/proc/<pid>/environ`. While the bridge is connected the token is useless to it (one live connection per token), but it could kill the bridge and reconnect with the token before the app-server closes. Same-user unsandboxed code is outside this boundary anyway.
- **Turn binding (#18):** a bridge `tools/call` runs only for the live turn that made it, identified by its `_meta` (`x-codex-turn-metadata.thread_id`/`turn_id`, as Codex 0.177.1 sends it) or else by a matching `mcpToolCall` item. Calls from a stopped turn, another turn, or no turn are refused, and so are the Craft tool calls of a sub-agent still running after its root turn ended.


## ChatGPT sign-in (#20)

The ChatGPT credential lives in the Codex profile (`auth.json`, file storage), not in Craft's credential store. Each app-server loads it at start and keeps the tokens in memory (and may write refreshed ones back).

- **Sign-out / sign-in reach live sessions.** `services/native-codex-account.ts` (server-core) calls `SessionManager.releaseNativeCodexClients()` before and after `account/logout`, and after a completed sign-in. Every agent with `releaseClientForAuthChange()` closes its app-server and waits for the process to exit. A running turn is stopped with a notice. The next message starts a fresh app-server and resumes the thread. An app-server that was still starting is aborted and never adopted.
- **Status.** The connection list (`LIST_WITH_STATUS`) and "Validate connection" check readiness, then `account/read`. The list uses a 15 s cache, and Validate reads fresh. Sign-in and sign-out invalidate the cache. Signed out shows as not authenticated.
- **`CODEX_HOME` is not in command envs.** Every `thread/start` / `resume` / `fork` (and the ephemeral completion thread) passes `config.shell_environment_policy.exclude = ["CODEX_HOME"]` (`NATIVE_CODEX_THREAD_CONFIG`). The app-server itself keeps `CODEX_HOME`. Checked by hand against 0.177.1 with a temp profile: `thread/shellCommand` running `env` shows `CODEX_HOME` without the policy and not with it, after `thread/start` and after `thread/resume`.
- **Commands can't read Craft's secrets (Explore, Ask, Guarded).** Both profiles deny reads and writes of `getProtectedReadPaths()` (`agent/core/protected-paths.ts`, shared with Craft's own read-only check):
  - The Codex profile (`CODEX_HOME`, wherever `CRAFT_CODEX_HOME` puts it).
  - systemd's `$CREDENTIALS_DIRECTORY`.
  - Every top-level entry of the config dir except `workspaces`, `docs`, `permissions`, `themes` and `tool-icons`. Well-known secret names are listed even before they exist.

  Each path appears in literal and real form for Craft's own checks. In the sandbox profiles, an entry that is itself a symlink is replaced by its target (`sandboxDenyPaths`): bubblewrap can't mount on a symlink and would otherwise abort every command. The list is rebuilt at every thread start/resume/fork, so a new secret file in the config dir is covered from the next app-server start.

  Deny-read covers the original locations only. A copy or hard link of a secret made while the session was in Execute (unsandboxed) is not a protected path, and stays readable after switching down to Ask, Guarded or Explore.

  Why a default-deny list and not "deny the config dir, re-allow carve-outs": in 0.177.1 on Linux a `read` entry inside a denied directory does not reopen it, and only `write` entries do (checked with `codex sandbox -P`).

  Checked live through `NativeCodexAgent` with the bundled 0.177.1, a mock model, dummy secrets, every Craft prompt approved, and a unit-like env (`env -i`, `umask 0077`, no DBus or `XDG_RUNTIME_DIR`, `CREDENTIALS_DIRECTORY` set). These were all refused, in Explore and Ask:
  - `cat` of the profile's `auth.json`, `credentials.enc`, `config.json*` (glob), a `~/…` path, preferences, drafts and logs, and the credentials dir;
  - a symlink to `auth.json`;
  - a hard link (`Invalid cross-device link`);
  - `cp`;
  - an escalated `cat`.

  Session plans/data, workspace skills, source guides and `docs/` stayed readable, and plans/data writable.
- **Old gap (superseded): commands could read `auth.json` by path.** The profile path is predictable (`<Craft config dir>/codex`), and the read-only and workspace-write sandboxes allow reads anywhere. In 0.177.1, deny-read entries exist only in named permission profiles (`[permissions.<id>.filesystem]`, `default_permissions`, or the `permissions` field on thread/turn start). Those can't be combined with the `sandbox` / `sandboxPolicy` fields, so Craft moved to profiles (above). Keyring storage (`cli_auth_credentials_store`: `file` | `keyring` | `auto` | `ephemeral` in 0.177.1) is not used. On a Linux desktop it stores the credential in the Secret Service login keyring, found through `/run/user/<uid>/bus` even without `DBUS_SESSION_BUS_ADDRESS`. Any same-user process that can reach the session bus can read that item. Ask/Guarded commands can `connect()` to Unix sockets, and the standard env passes the bus address. A service started at boot would find the login keyring locked until a desktop login, and a server without a Secret Service has nowhere to store it. Switching modes would also strand existing `auth.json` sign-ins. Craft's read-only check still auto-allows `cat` and similar commands for any path in Explore and Ask; the sandbox is what now refuses the read.
- **Auxiliary completions** (titles, `call_llm`) run an ephemeral read-only thread with `approvalPolicy: "untrusted"` and a client that refuses every approval request, so no command from those threads runs. Under `never`, their shell commands would run unchecked (#20 review, F2).
- **Ask/Guarded: privileged service sockets are denied** (`serviceSocketDenyPaths`, `craft-workspace` only):
  - The Docker daemon socket, by real path (`/run/docker.sock`; bubblewrap aborts on a deny entry under the symlinked `/var/run`).
  - The user's runtime dir `/run/user/<uid>` (and `$XDG_RUNTIME_DIR` if set): `systemd-run --user`, the session bus, rootless docker/podman, ssh-agent and gpg-agent.

  Without this, an approved `docker run -v <profile>:/x alpine cat /x/auth.json` or `systemd-run --user cat …/auth.json` read the credential from outside the sandbox. Both were checked live through NativeCodexAgent; now they fail with `connect: permission denied` / `Operation not permitted`. HTTPS, localhost TCP and plain TCP still work. Missing paths (no lingering on a headless boot) don't break bubblewrap.

  Trade-off: approved Ask/Guarded commands can't use docker, `systemd-run --user`, ssh-agent or gpg-agent; use Execute for those. Codex's managed network proxy (`features.network_proxy` plus `network.domains`) blocks these sockets too, but it also blocks localhost/private addresses and doesn't carry raw TCP, so it wasn't used. Explore needs none of this, because `connect()` is refused there.
- **Not guaranteed:**
  - Execute (unsandboxed, by design).
  - Anything an approved Ask/Guarded command reaches through a more-privileged process that isn't covered above: a daemon listening on TCP, an X11 server (abstract sockets and `DISPLAY` stay reachable while network is on), other Unix sockets outside `/run/user/<uid>` (an ssh-agent under `/tmp`, group-owned daemon sockets such as libvirt's), or `ssh localhost` with a key that needs no agent. In Ask these need the user's approval; in Guarded, the risk check's.
  - Craft's own tools (Read, MCP tools), which run in Craft's server process, not in the sandbox. Their path checks are separate (#17 follow-up).
  - Files created in the config dir under a new name after an app-server started (covered from the next start).
  - Other credentials on disk (`~/.ssh`, `~/.codex`, cloud CLIs), which are out of scope here.
