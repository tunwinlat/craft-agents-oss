# Pending Release Notes

This file accumulates release notes for the next unreleased version. PRs that add user-visible behavior should append a bullet to the relevant section here. Never create versioned files (`X.Y.Z.md`) in feature commits: they are created at release time from this file, which is then reset to empty sections. See [`docs/releasing.md`](../../../../docs/releasing.md). The in-app loader only reads `X.Y.Z.md` files, so this file is never shown to users. Each `X.Y.Z.md` is also the body of that version's GitHub Release.

## Features

## Improvements

## Bug Fixes

- **Works next to Craft Agents** — Muskeg Hub no longer registers the `craftagents://` link scheme, which belongs to upstream Craft Agents. With both apps installed, whichever app opened last used to receive the other's links. Muskeg Hub now registers only `muskeghub://` and, on macOS and Windows, gives back a `craftagents://` registration left by 1.0.0 or 1.0.1. `craftagents://` links in old sessions still open inside Muskeg Hub. (#73)

## Breaking Changes
