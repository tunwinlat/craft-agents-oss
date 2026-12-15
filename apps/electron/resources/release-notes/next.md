# Pending Release Notes

This file accumulates release notes for the next unreleased version. PRs that add user-visible behavior should append a bullet to the relevant section here. Never create versioned files (`X.Y.Z.md`) in feature commits: they are created at release time from this file, which is then reset to empty sections. See [`docs/releasing.md`](../../../../docs/releasing.md). The in-app loader only reads `X.Y.Z.md` files, so this file is never shown to users. Each `X.Y.Z.md` is also the body of that version's GitHub Release.

## Features

## Improvements

## Bug Fixes

## Breaking Changes

- **Sharing is off until you turn it on** — Sharing a session or publishing a page uploads a copy to thecraftagents.com, a service run by the upstream Craft Agents project, not Muskeg Hub. Both are now off, including after you update. The first time you share or publish, Muskeg Hub names the service and what it uploads, and asks before it sends anything. You can also turn each on in Settings → App → Sharing. Links you shared before stay online until you stop sharing them, and Stop Sharing and Unpublish always work. Self-hosters can point sharing at their own service with `MUSKEG_SESSION_SHARE_URL` and `MUSKEG_PAGES_SHARE_API_URL`. (#71)
