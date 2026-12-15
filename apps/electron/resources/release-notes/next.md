# Pending Release Notes

This file accumulates release notes for the next unreleased version. PRs that add user-visible behavior should append a bullet to the relevant section here. Never create versioned files (`X.Y.Z.md`) in feature commits: they are created at release time from this file, which is then reset to empty sections. See [`docs/releasing.md`](../../../../docs/releasing.md). The in-app loader only reads `X.Y.Z.md` files, so this file is never shown to users. Each `X.Y.Z.md` is also the body of that version's GitHub Release.

## Features

## Improvements

- **Smaller Windows install** — The Windows app no longer includes the bundled Bun runtime twice, so the installer is about 15 MB smaller and the installed app about 108 MB smaller. The document tools still need `uv` installed; the README explains how. (#74)

## Bug Fixes

- **Electron 45** — The app now runs on Electron 45.7.0 (Chromium 156, Node.js 24) instead of 39.2.7, which closes 12 Electron security advisories, and the updater (electron-updater 6.8.12) handles download redirects and cached update files more strictly. Electron 45 needs macOS 13 or later when you build the macOS app yourself. (#79)

## Breaking Changes
