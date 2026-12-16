# Bundled Resources

This folder contains assets that are bundled with the Electron app and synced to the user's `~/.craft-agent/` directory on every launch.

## How It Works

1. **Build time**: `scripts/copy-assets.ts` copies this folder to `dist/resources/`
2. **Package time**: electron-builder includes `dist/resources/` in the app bundle
3. **Runtime**: `getBundledAssetsDir()` resolves paths to these bundled assets
4. **Launch**: Each asset type syncs to the user's home directory

## Asset Types

| Folder/File | Synced To | Sync Behavior |
|-------------|-----------|---------------|
| `docs/` | `~/.craft-agent/docs/` | Always overwrite on launch |
| `themes/` | `~/.craft-agent/themes/` | Always overwrite on launch |
| `permissions/` | `~/.craft-agent/permissions/` | Always overwrite on launch |
| `tool-icons/` | `~/.craft-agent/tool-icons/` | Always overwrite on launch |
| `release-notes/` | `~/.craft-agent/release-notes/` | Always overwrite on launch |
| `config-defaults.json` | `~/.craft-agent/config-defaults.json` | Always overwrite on launch |

## Renaming or Removing a Doc

Sync only writes files; it never deletes. A renamed doc therefore leaves its old file on every existing install. When you `git mv` a doc, add the old and new names to `LEGACY_DOC_REDIRECTS` in `packages/shared/src/docs/index.ts`: sync then overwrites the old path with a short pointer to the new file. Update every reference to the old name (other docs, `DOC_REFS`, the system prompt). `packages/shared/src/docs/__tests__/docs-sync.test.ts` fails on a dangling link or a leftover reference to the old name.

## Why Sync on Every Launch?

- Ensures users always have the latest defaults/docs when the app updates
- Consistent behavior between debug and release builds
- No stale configuration causing confusion

## Other Files (Not Synced)

These files are used by electron-builder or the app directly, not synced to user home:

| File | Purpose |
|------|---------|
| `brand/` | Muskeg Hub logo and icon SVG sources (see `brand/README.md`) |
| `icon.*`, `icon.icon/` | App icons (icns, ico, png, svg) and the macOS 26 Liquid Glass icon source, generated from `brand/` |
| `Assets.car` | macOS compiled asset catalog (optional; built on macOS 26 from `icon.icon/`, see `generate-icons.sh`) |
| `dmg-background.*` | DMG installer background, generated from `brand/` |
| `generate-icons.sh` | Regenerates every derived icon and image from `brand/` |

## Single Source of Truth

The files in this folder are the **source of truth** for bundled defaults:
- Edit `config-defaults.json` here to change default settings
- Edit files in `docs/` to update documentation
- Edit files in `themes/` to update bundled themes

There is no TypeScript fallback - if the bundled JSON file is missing, the app will fail with a clear error.

## Release Notes Authoring

**Never create `{version}.md` files in feature commits.** Versioned files in `release-notes/` are owned by the release skill — it consolidates pending entries into `{version}.md` at release-prep time and resets the scratch file.

For PRs that add user-visible behavior, append a bullet to the relevant section in [`release-notes/next.md`](release-notes/next.md). Match the tone and depth of recent versioned files (e.g. `0.9.0.md`): bold short title — detailed paragraph — issue reference — commit hash.

**Why this exists:** during v0.9.0 prep, two feature commits had pre-emptively written `0.8.14.md` and `0.8.15.md` (guessing patch releases), but the changes ended up rolled into a minor. Both files had to be deleted and folded back in — without that cleanup, they would have surfaced as ghost versions in the in-app release-notes panel.
