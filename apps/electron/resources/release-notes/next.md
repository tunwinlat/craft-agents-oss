# Pending Release Notes

This file accumulates release notes for the next unreleased version. PRs that add user-visible behavior should append a bullet to the relevant section here. Never create versioned files (`X.Y.Z.md`) in feature commits: they are created at release time from this file, which is then reset to empty sections. See [`docs/releasing.md`](../../../../docs/releasing.md). The in-app loader only reads `X.Y.Z.md` files, so this file is never shown to users. Each `X.Y.Z.md` is also the body of that version's GitHub Release.

## Features

## Improvements

## Bug Fixes

- **Security:** Local MCP servers, sandboxed scripts and agent subprocesses no longer inherit OAuth client IDs or secrets, build or signing secrets, or the Native Codex profile location from the app's environment. Tool processes also no longer inherit generic `*_TOKEN`, `*_SECRET`, `*_PASSWORD`, `*_API_KEY` and `*_PRIVATE_KEY` variables: set any value a local MCP server needs in that source's own `env`. (#72)

## Breaking Changes
