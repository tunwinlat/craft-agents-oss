# Pending Release Notes

This file accumulates release notes for the next unreleased version. PRs that add user-visible behavior should append a bullet to the relevant section here. Versioned files (`X.Y.Z.md`) are owned by the release skill — never create them in feature commits. The in-app loader only reads `X.Y.Z.md` files, so this file is never shown to users.

## Features

- Hosts that opt in to the native Codex beta can select Codex Auto (read-only) for new sessions without changing existing Pi or Claude connections.

- **The app is now Muskeg Hub** — This fork of Craft Agents now has its own name and its own icon, a mark of two black spruce in front of a low sun above a bog pool. The new name and icon appear in the app window, the Dock and taskbar, the Web UI, the installers and the docs. The experimental browser helper "Crafty" is now called "Muskie". Your existing data folder (`~/.craft-agent`), settings, sessions and `CRAFT_*` environment variables keep working unchanged. Every `CRAFT_*` variable can also be set as `MUSKEG_*`; if both are set, `CRAFT_*` wins. Muskeg Hub is not affiliated with or endorsed by Craft Docs Ltd. (`e1538809`, `950d3803`)

## Improvements

## Bug Fixes

## Breaking Changes

- **New app identity** — The app ID is now `ca.pocotech.muskeg-hub`, so the operating system treats Muskeg Hub as a new app. On macOS, grant privacy permissions such as Local Network again when you are asked. Old Dock or taskbar pins point at the previous app. New deep links use `muskeghub://`, and existing `craftagents://` links still open the app. The CLI is now `muskeg-cli`, and `craft-cli` still works. Packaged builds no longer check for updates.
