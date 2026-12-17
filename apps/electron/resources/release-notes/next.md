# Pending Release Notes

This file accumulates release notes for the next unreleased version. PRs that add user-visible behavior should append a bullet to the relevant section here. Never create versioned files (`X.Y.Z.md`) in feature commits: they are created at release time from this file, which is then reset to empty sections. See [`docs/releasing.md`](../../../../docs/releasing.md). The in-app loader only reads `X.Y.Z.md` files, so this file is never shown to users. Each `X.Y.Z.md` is also the body of that version's GitHub Release.

## Features

- **Page groups** — Sort the Pages library into groups: drag a Page onto another to group the two, collapse a group from its header, and rename or ungroup it from its ⋯ menu. Every move is also in a Page's **Move to group** menu, and the sidebar's Pages list shows the groups as folders.
- **Design mode for Pages** — Click **Design** in a Page's header, then click an element, select text or paint over an area and write what should change. **Send to agent** opens a new chat with your comments, and Muskeg Hub updates the Page.
- **Automations can put their sessions in a project** — Pick a project in an automation's **Project** menu, and the sessions its prompts start join that project (its working folder, context and memory). A project's page lists its automations in a new **Automations** tab.

## Improvements

- **Muskeg Hub names on the wire** — MCP servers, OAuth servers and Codex now see Muskeg Hub instead of Craft Agents. MCP sign-in without dynamic registration uses the client ID `muskeg-hub`, and the handshake names are `muskeg-hub` and `muskeg-hub-validator`. Existing MCP OAuth connections keep the client ID they were authorized with, so they keep refreshing without signing in again; new ones use `muskeg-hub`.
- **Codex tools appear as `mcp__muskeg__*`** — Muskeg Hub's built-in Codex bridge is now named `muskeg`, and Codex reports `muskeg_hub` as the client. Sandbox profiles are now `muskeg-explore` and `muskeg-workspace`. Threads started earlier resume as before, and always-allow rules are unchanged. An MCP server you named `craft` in Codex is now treated as your own server.
- **New workspaces use `muskeg-workspace-<slug>` plugin names** — Existing workspaces keep the name they have and need nothing.
- **Safer credentials file** — `credentials.enc` is rewritten in a new format on first start. The original is kept as `credentials.enc.legacy-craft-v2.bak` (mode `0600`) and every write is checked before it replaces the file. A file that can't be read is renamed to `credentials.enc.corrupt-<time>-<id>` instead of being deleted. Logging out removes these copies. Delete the backup once you're sure you won't roll back.
- **Agent docs use Muskeg Hub names** — The guides Muskeg Hub gives its agent (in the `docs` folder of the data folder) now say Muskeg Hub instead of Craft Agents. The CLI guide is now `muskeg-cli.md`. The old `craft-cli.md` file is replaced on the next start with a short note that points to it, so older sessions that still name it keep working. The `~/.craft-agent` data folder, the `craft-agent` command inside agent sessions and links to upstream's docs are unchanged.
- **`MUSKEG_*` variables in automations and Pages** — Automations now document `MUSKEG_SESSION_NAME`, `MUSKEG_LABEL`, `MUSKEG_EVENT`, `MUSKEG_NEW_STATE` and the other event variables, `MUSKEG_PAGE_*` for page scripts and `MUSKEG_WH_*` for webhook secrets. Only the prefix changed. The `CRAFT_*` names still work as legacy aliases, so existing `${CRAFT_…}` placeholders and scripts need no change. If a secret is set under both `MUSKEG_WH_X` and `CRAFT_WH_X` with different values, `CRAFT_WH_X` wins and a warning is logged.
- **Pages talk over `muskeg-pages/v1`** — The Pages bridge protocol is documented as `muskeg-pages/v1`. Existing Pages that use the old `craft-pages/v1` name keep working, and new Pages should accept both names in their message handler.

## Bug Fixes

- **Google AI Studio setup works again** — Gemini 2.5 Flash and 2.5 Pro were shut down by Google on December 1, so setting up a Google AI Studio key failed with "Model not found". Setup now starts with Google's current models, skips ones your key can't use, and names the model in any error. Connections and chats still set to Gemini 2.5 Flash/Pro move to Gemini 3.5 Flash Lite and Gemini 3.8 Flash, and web search with a Gemini key uses the chat's model.
- **Rename puts the cursor in the name field** — Choosing **Rename** in a Page's ⋯ menu now focuses the name field.

## Breaking Changes

- **Warning: upgrade the desktop app and the headless server together** — After the first start, `credentials.enc` is in a new format that older builds can't read: an older build treats it as damaged and **deletes it**. Don't run an older build against a config folder a newer build has used. To go back, quit every Muskeg Hub process, copy `credentials.enc.legacy-craft-v2.bak` over `credentials.enc` (keep mode `0600`) and start the older build. Credentials you added after the upgrade are lost; enter them again. See [Upgrade notes and rollback](../../../../docs/releasing.md#upgrade-notes-and-rollback-credentials-file-web-ui-sessions).
- **One-time Web UI sign-out** — The Web UI's session signing label changed, so everyone is signed out once after the server restarts and signs in again.
