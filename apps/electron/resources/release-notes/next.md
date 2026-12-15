# Pending Release Notes

This file accumulates release notes for the next unreleased version. PRs that add user-visible behavior should append a bullet to the relevant section here. Never create versioned files (`X.Y.Z.md`) in feature commits: they are created at release time from this file, which is then reset to empty sections. See [`docs/releasing.md`](../../../../docs/releasing.md). The in-app loader only reads `X.Y.Z.md` files, so this file is never shown to users. Each `X.Y.Z.md` is also the body of that version's GitHub Release.

## Features

## Improvements

## Bug Fixes

## Breaking Changes

- **`craftagents://` links from other apps no longer open Muskeg Hub** — Muskeg Hub now registers only `muskeghub://` with the operating system, so it no longer takes over `craftagents://` links, which belong to Craft Agents. On macOS and Windows it also gives back a `craftagents://` registration left by 1.0.0 or 1.0.1. `craftagents://` links inside Muskeg Hub still work. If you keep `craftagents://` links in notes, bookmarks or scripts, change them to `muskeghub://`. On Linux, if `xdg-mime query default x-scheme-handler/craftagents` still prints `muskeg-hub.desktop`, open Craft Agents once so it claims its links again, or remove the entry with `sed -i '/^x-scheme-handler\/craftagents=muskeg-hub\.desktop;\?$/d' ~/.config/mimeapps.list`. (#73)
