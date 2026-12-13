# Native Codex session backend

The production Codex provider uses the bundled app-server runtime and a Craft-owned profile. `NativeCodexAgent` receives its session runtime from the host, which authorizes workspace access and handles session lifecycle. Device login, event mapping, MCP bridging, and runtime resolution are part of this provider.

## Permission modes

`codexPolicy` (in `native-codex-agent.ts`) maps Craft's modes to Codex turn settings:

| Craft mode | Sandbox | Network | Approval policy | Env profile |
|---|---|---|---|---|
| Explore | `readOnly` | off | `untrusted` | restricted |
| Ask / Guarded | `workspaceWrite`: plans, data, private TMPDIR; `/tmp` and `$TMPDIR` excluded | on | `untrusted` | standard |
| Execute | `dangerFullAccess` | on | `on-request` | standard |

- With `untrusted`, Codex runs only its known-safe read-only commands itself. Every other command, and every patch, comes back as `item/commandExecution/requestApproval` or `item/fileChange/requestApproval`. `authorize()` then applies the live mode: Explore's validator, Ask's prompt, or Guarded's risk check.
- The restricted env (`buildCodexEnv(..., { restricted: true })`) drops `SSH_AUTH_SOCK`, `DBUS_SESSION_BUS_ADDRESS` and `XDG_RUNTIME_DIR`. Short-lived helper runtimes (model list, usage, mini completions) always use it. Moving into or out of Explore restarts the app-server between turns, and the thread resumes.
- Each app-server gets a private `TMPDIR` (`$TMPDIR/craft-codex-XXXX`, mode 0700). It is removed when that runtime closes.
- The app-server cwd is the session's working directory, never the workspace root or the system temp dir. If neither is usable it falls back to the session folder.
- Changing the mode during a turn: a turn started in Execute is stopped, and its app-server and sub-agents are closed. Otherwise Craft checks the rest of the turn under the new mode, and the Codex sandbox follows from the next message. Both cases show an `info` notice.
- `setup.ts` installs profile rules that turn deletions (`rm`, `git clean`, `xargs rm`, `shred`, `unlink`, `rmdir`) into approval requests, so Execute can run them. Ask/Guarded do not depend on these rules.
