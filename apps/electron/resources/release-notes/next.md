# Pending Release Notes

This file accumulates release notes for the next unreleased version. PRs that add user-visible behavior should append a bullet to the relevant section here. Never create versioned files (`X.Y.Z.md`) in feature commits: they are created at release time from this file, which is then reset to empty sections. See [`docs/releasing.md`](../../../../docs/releasing.md). The in-app loader only reads `X.Y.Z.md` files, so this file is never shown to users. Each `X.Y.Z.md` is also the body of that version's GitHub Release.

## Features

## Improvements

## Bug Fixes

- The sign-in result page shown in the browser after OAuth now escapes all values and is served with a strict Content Security Policy.
- Desktop sign-in (sources and ChatGPT) now accepts only the browser callback that matches the sign-in in progress, ignores stray or forged ones, and the ChatGPT sign-in times out instead of waiting forever.
- **Security:** Local MCP servers, sandboxed scripts and agent subprocesses no longer inherit OAuth client IDs or secrets, build or signing secrets, or the Native Codex profile location from the app's environment. Local MCP servers and sandboxed scripts also no longer inherit Azure identity variables (`AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET`, `AZURE_CLIENT_CERTIFICATE_PATH`, `AZURE_CLIENT_CERTIFICATE_PASSWORD`, `AZURE_USERNAME`, `AZURE_PASSWORD`), `APPLE_*`, or generic `*_TOKEN`, `*_SECRET`, `*_PASSWORD`, `*_API_KEY` and `*_PRIVATE_KEY` variables: set any value a local MCP server needs in that source's own `env`. Agent shells keep these, so `gh`, `az` and Terraform work as before. (#72)
- Updated dependencies with known security vulnerabilities to patched versions: sharp 0.35.6 (libvips, libheif and librsvg fixes), tar 8, zod 4.6, KaTeX 0.18 and glob (removed, it was unused).

## Breaking Changes
