# Pending Release Notes

This file accumulates release notes for the next unreleased version. PRs that add user-visible behavior should append a bullet to the relevant section here. Never create versioned files (`X.Y.Z.md`) in feature commits: they are created at release time from this file, which is then reset to empty sections. See [`docs/releasing.md`](../../../../docs/releasing.md). The in-app loader only reads `X.Y.Z.md` files, so this file is never shown to users. Each `X.Y.Z.md` is also the body of that version's GitHub Release.

## Features

- **Turn off automatic update checks** — Settings → App → About has a new **Check for updates automatically** switch, on by default. When it's off, Muskeg Hub doesn't look for updates until you choose **Check Now**. `MUSKEG_DISABLE_UPDATES=1` still turns off all update checks, including Check Now, and shows the switch as off. (#76)

## Improvements

## Bug Fixes

## Breaking Changes
