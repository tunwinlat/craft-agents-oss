# Pending Release Notes

This file accumulates release notes for the next unreleased version. PRs that add user-visible behavior should append a bullet to the relevant section here. Never create versioned files (`X.Y.Z.md`) in feature commits: they are created at release time from this file, which is then reset to empty sections. See [`docs/releasing.md`](../../../../docs/releasing.md). The in-app loader only reads `X.Y.Z.md` files, so this file is never shown to users. Each `X.Y.Z.md` is also the body of that version's GitHub Release.

## Features

## Improvements

## Bug Fixes

- The sign-in result page shown in the browser after OAuth now escapes all values and is served with a strict Content Security Policy.
- Desktop sign-in (sources and ChatGPT) now accepts only the browser callback that matches the sign-in in progress, ignores stray or forged ones, and the ChatGPT sign-in times out instead of waiting forever.

## Breaking Changes
