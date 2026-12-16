# Pending Release Notes

This file accumulates release notes for the next unreleased version. PRs that add user-visible behavior should append a bullet to the relevant section here. Never create versioned files (`X.Y.Z.md`) in feature commits: they are created at release time from this file, which is then reset to empty sections. See [`docs/releasing.md`](../../../../docs/releasing.md). The in-app loader only reads `X.Y.Z.md` files, so this file is never shown to users. Each `X.Y.Z.md` is also the body of that version's GitHub Release.

## Features

- **Page groups** — Sort the Pages library into groups: drag a Page onto another to group the two, collapse a group from its header, and rename or ungroup it from its ⋯ menu. Every move is also in a Page's **Move to group** menu, and the sidebar's Pages list shows the groups as folders.
- **Design mode for Pages** — Click **Design** in a Page's header, then click an element, select text or paint over an area and write what should change. **Send to agent** opens a new chat with your comments, and Muskeg Hub updates the Page.
- **Automations can put their sessions in a project** — Pick a project in an automation's **Project** menu, and the sessions its prompts start join that project (its working folder, context and memory). A project's page lists its automations in a new **Automations** tab.

## Improvements

## Bug Fixes

- **Google AI Studio setup works again** — Gemini 2.5 Flash and 2.5 Pro were shut down by Google on December 1, so setting up a Google AI Studio key failed with "Model not found". Setup now starts with Google's current models, skips ones your key can't use, and names the model in any error. Connections and chats still set to Gemini 2.5 Flash/Pro move to Gemini 3.5 Flash Lite and Gemini 3.8 Flash, and web search with a Gemini key uses the chat's model.
- **Rename puts the cursor in the name field** — Choosing **Rename** in a Page's ⋯ menu now focuses the name field.

## Breaking Changes
