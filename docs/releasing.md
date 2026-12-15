# Releasing Muskeg Hub

This is the release contract: what a Muskeg Hub release consists of, how it is built, and the
rules the GitHub release workflow must follow so that installed apps can update themselves.
The in-app updater (electron-updater with the GitHub provider) reads only what this document
describes, so a release that doesn't follow it either fails to update users or updates them to
the wrong thing.

Scope for 1.0.x:

| Platform | Installer | In-app updates |
|---|---|---|
| Windows x64 | NSIS, per user (`Muskeg-Hub-x64.exe`) | Yes |
| Linux x64 | AppImage (`Muskeg-Hub-x86_64.AppImage`) | Yes, when run as an AppImage |
| macOS | Not released | No (unsigned macOS apps can't auto-update; the app never checks) |

Releases live at <https://github.com/tunwinlat/muskeg-hub/releases>.

## 1. Versions and tags

- Version format: `X.Y.Z` (semver, no prerelease suffix for now). The first release is `1.0.1`.
  Muskeg Hub versions are independent of upstream Craft Agents versions.
- Tag format: `vX.Y.Z` (for example `v1.0.1`), on the commit that is released. electron-updater
  expects the `v` prefix (`vPrefixedTagName: true` in `electron-builder.yml`).
- A version is released once. Never move a tag or reuse a version number: installed apps compare
  versions only, so a rebuilt `1.0.1` would never reach anyone who already has `1.0.1`.

### Where the version lives

Bump all of these together, in one commit, before tagging:

- `"version"` in every workspace `package.json` that follows the app version: the root
  `package.json` and every `apps/*/package.json` and `packages/*/package.json`, **except**
  `packages/session-mcp-server` (versioned independently). For 1.0.1 that is 14 files.
  `apps/electron/package.json` is what the app reports at runtime (`app.getVersion()`), and
  `packages/shared/package.json` is what the shared `getAppVersion()` reads.
- `bun.lock`: run `bun install` after editing the package.json files (it rewrites the 13
  workspace `version` lines), then check `bun install --frozen-lockfile` passes.
- Docs that quote the current version: `README.md` ("The current version is …") and the
  placeholder in `.github/ISSUE_TEMPLATE/bug_report.yml`.

`bun run release:check vX.Y.Z` verifies the package.json part (see section 3).

## 2. Release notes

Single source of truth: `apps/electron/resources/release-notes/X.Y.Z.md`.

- That file is bundled into the app (What's New) **and** is the GitHub Release body. electron-updater
  reads the release body from GitHub as the update's `releaseNotes`, so the in-app notes and the
  release page always say the same thing.
- `apps/electron/resources/release-notes/next.md` is the pending-notes accumulator: feature PRs add
  bullets there. It is never shown in the app and never used as a release body.
- Rolling notes into a release, in the version-bump commit:
  1. Create `X.Y.Z.md` from the bullets in `next.md`. Keep the section headings that have bullets
     (`## Features`, `## Improvements`, `## Bug Fixes`, `## Breaking Changes`), drop empty ones.
  2. Reset `next.md` to its empty template (the intro paragraph plus the four empty headings).
- The release workflow fails if `X.Y.Z.md` is missing or has only headings.

## 3. Release gate: `bun run release:check`

```bash
bun run --silent release:check v1.0.1 > release-notes.md
```

`scripts/release/check-release.ts` (tests: `scripts/release/__tests__/`):

- exits **0** when the tag is `vX.Y.Z`, every versioned package.json is at `X.Y.Z`, and
  `X.Y.Z.md` exists with content; stdout is the notes file, verbatim (the release body);
- exits **1** otherwise and lists every problem on stderr (stdout stays empty);
- exits **2** on a usage error.

Diagnostics go to stderr only, so redirecting stdout is safe. `--root <dir>` checks another checkout.

## 4. Building

Every build passes `--publish never`. electron-builder must never talk to GitHub: on CI with a tag
it would otherwise try to publish by itself. (`publish.releaseType: draft` in `electron-builder.yml`
is a second safety net: anything electron-builder publishes by mistake lands in a draft, which
installed apps never see.) The `publish` block still matters: it is how electron-builder writes the
update feed into the app (`resources/app-update.yml`) and generates `latest*.yml`.

| Platform | Runner | Command (from the repo root) |
|---|---|---|
| Windows x64 | `windows-latest` | `powershell -ExecutionPolicy Bypass -File apps/electron/scripts/build-win.ps1` |
| Linux x64 | `ubuntu-latest` (or any x64 Linux with `bun`, `node`, `npx`, `curl`, `unzip`) | `bash apps/electron/scripts/build-linux.sh x64` |

Both scripts install dependencies, download the pinned Bun runtime (checksum-verified), stage the
Claude Agent SDK binary and ripgrep, build the app, package it with electron-builder, check the
bundle for a baked-in Sentry DSN, verify the update metadata, and finish by printing the packaged
`app-update.yml` and the list of files to upload. They fail if any expected file is missing, or if
`latest*.yml` doesn't reference the installer by name.

Build environment rules:

- No `GH_TOKEN`/`GITHUB_TOKEN` in the build steps' environment (not needed; least privilege).
- No `CSC_LINK`/`WIN_CSC_LINK`/`CSC_KEY_PASSWORD` for 1.0.x (see section 8: signing changes the
  update contract).
- Optional OAuth client IDs (`SLACK_OAUTH_CLIENT_ID`, `SLACK_OAUTH_CLIENT_SECRET`,
  `MICROSOFT_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_*`) are baked into the main bundle if set.
- No Sentry DSN (the build fails on one unless `MUSKEG_ALLOW_SENTRY=1`).

## 5. Artifacts

Output directory: `apps/electron/release/`. Names are static (no version in the file name) and
must not change between releases: `latest*.yml`, the install scripts and the docs refer to them.

| File | Platform | What it is | Attach to release |
|---|---|---|---|
| `Muskeg-Hub-x64.exe` | Windows | NSIS installer (unsigned in 1.0.x) | **Yes** |
| `Muskeg-Hub-x64.exe.blockmap` | Windows | Block map for differential downloads | **Yes** |
| `latest.yml` | Windows | Update manifest: version, file name, sha512, size | **Yes** |
| `Muskeg-Hub-x86_64.AppImage` | Linux | AppImage (block map embedded in the file) | **Yes** |
| `latest-linux.yml` | Linux | Update manifest: version, file name, sha512, size, blockMapSize | **Yes** |
| `win-unpacked/`, `linux-unpacked/`, `builder-*.yml`, `builder-debug.yml` | both | build intermediates | No |
| `*.dmg`, `*.zip`, `latest-mac.yml` | macOS | not built or released in 1.0.x | No |

So every release has exactly **five** assets:

```
Muskeg-Hub-x64.exe
Muskeg-Hub-x64.exe.blockmap
latest.yml
Muskeg-Hub-x86_64.AppImage
latest-linux.yml
```

Notes:

- The AppImage name uses electron-builder's Linux arch name (`x86_64`, not `x64`). Don't rename it
  after the build: `latest-linux.yml` names the file, and the updater downloads exactly that name.
  (Installed AppImages are replaced in place whatever their local file name, as long as that name
  has no version number in it.)
- Both `latest.yml` and `latest-linux.yml` reference their installer by bare file name and carry
  its sha512. Upload the files exactly as built. Changing an installer after the build (re-signing,
  re-zipping) breaks its sha512 and every update fails.
- Each yml must say `version: X.Y.Z` matching the tag.

The packaged `resources/app-update.yml` (inside the installer, written by electron-builder) is:

```yaml
owner: tunwinlat
repo: muskeg-hub
provider: github
releaseType: draft
vPrefixedTagName: true
updaterCacheDirName: muskeg-hub-updater
```

(`releaseType` here is inert at runtime; electron-updater reads only the release marked Latest.)

## 6. Release workflow contract

This is the checklist the GitHub Actions release workflow (not written yet) must implement.

**Trigger:** push of a tag matching `v*.*.*`. Optionally `workflow_dispatch` with a `tag` input for
re-runs; it must check out that tag, never a branch head.

**Permissions:** `contents: read` for every job except the final publish job, which needs
`contents: write`. Pin third-party actions to commit SHAs. Use `bun install --frozen-lockfile`.

1. **Gate** (ubuntu): `bun run --silent release:check "$GITHUB_REF_NAME" > release-notes.md`.
   Fail the run on a non-zero exit. Keep `release-notes.md` as an artifact.
2. **Build** (in parallel, `fail-fast: true`):
   - `windows-latest`: `build-win.ps1`; upload `Muskeg-Hub-x64.exe`, `Muskeg-Hub-x64.exe.blockmap`,
     `latest.yml` as a workflow artifact.
   - `ubuntu-latest`: `build-linux.sh x64`; upload `Muskeg-Hub-x86_64.AppImage`, `latest-linux.yml`.
3. **Verify** (ubuntu, after both builds), fail on any mismatch:
   - all five files are present and non-empty, nothing else is attached;
   - `latest.yml` and `latest-linux.yml` say `version: X.Y.Z` (tag without `v`);
   - each yml's `path:` and `files[0].url` is the installer's file name;
   - each yml's `sha512` equals `base64(sha512(installer))` and `size` equals the file size:
     `openssl dgst -sha512 -binary FILE | base64 -w0`;
   - no release for this tag exists yet (`gh release view "$TAG"` fails), unless re-running into an
     existing **draft**.
4. **Publish** (ubuntu, `contents: write`), in this order:
   1. Create the release as a **draft**: tag `vX.Y.Z`, title `Muskeg Hub X.Y.Z`, body from
      `release-notes.md` (`gh release create "$TAG" --draft --verify-tag --title "Muskeg Hub X.Y.Z" --notes-file release-notes.md`).
   2. Upload the five assets to the draft (`gh release upload "$TAG" <files> --clobber`).
   3. Check the draft lists exactly the five assets with the expected sizes.
   4. Publish it: not draft, not prerelease, marked Latest
      (`gh release edit "$TAG" --draft=false --prerelease=false --latest`).

   Assets go up before publishing because installed apps poll every 6 hours: a published Latest
   release without its `latest.yml` makes every check fail with "Cannot find latest.yml".
5. **Post-release check** (ubuntu): see section 9, steps 1–2.

**Required end state:** release `vX.Y.Z` is published, not a draft, not a prerelease, marked Latest,
has exactly the five assets, and its body equals `apps/electron/resources/release-notes/X.Y.Z.md`
at the tagged commit.

## 7. Channels and prereleases

- One channel, `latest`. No beta channel and no channel picker in 1.0.x.
- Stable apps (version without a prerelease suffix) run with `allowPrerelease = false`. They read
  `https://github.com/tunwinlat/muskeg-hub/releases/latest`, the single release GitHub marks
  **Latest**, and download that release's `latest.yml`/`latest-linux.yml`. Drafts and prereleases are
  invisible to them, and so is any published release that isn't marked Latest.
- `allowDowngrade = false`: apps never install a version lower than their own.
- `release:check` rejects prerelease tags (`v1.1.0-beta.1`). To add a beta line later: allow the tag
  format in `check-release.ts`, publish such tags with `--prerelease` and **without** `--latest`, and
  decide whether beta builds read `beta.yml` (needs `generateUpdatesFilesForAllChannels` or a channel
  in the build) or the default `latest.yml`. Apps with a prerelease version set `allowPrerelease = true`
  and see prereleases too (electron-updater's GitHub provider then walks the releases feed instead of
  `/releases/latest`).

## 8. Signing

**1.0.x installers are unsigned.**

- Windows: SmartScreen shows "Windows protected your PC" when a browser-downloaded installer runs for
  the first time (More info → Run anyway). In-app updates install silently: electron-updater
  downloads them itself, so they carry no mark-of-the-web, and per-user installs need no UAC prompt.
- Update integrity comes from the sha512 in `latest.yml`/`latest-linux.yml`, fetched over HTTPS from
  github.com. No signature is checked: the packaged `app-update.yml` has no `publisherName`, so
  electron-updater skips Windows signature verification.
- `electron-builder.yml` must not set `win.signtoolOptions.publisherName`, `win.azureSignOptions` or
  `verifyUpdateCodeSignature` while builds are unsigned (`scripts/release/__tests__/install-identity.test.ts`
  enforces this). With a `publisherName` in `app-update.yml`, the app would reject every unsigned update.
- Linux: AppImages are not signed; nothing changes for updates.
- macOS: out of scope (not built, updates disabled at runtime).

**When Windows signing is added later:**

- Sign inside electron-builder (`win.azureSignOptions` or a `win.signtoolOptions.sign` hook) so
  `latest.yml` hashes the signed installer. Never sign the `.exe` after electron-builder has run
  (upstream's old workflow did this; it would break the sha512 of every update).
- electron-builder then writes the certificate's publisher name into `app-update.yml`. From that
  version on, installed apps accept only updates signed by that publisher. Apps still on an unsigned
  version have no `publisherName` and accept the first signed update normally.
- If the certificate's subject name ever changes, list both names in `win.signtoolOptions.publisherName`
  for at least one release, or installed apps reject the update.
- Signing removes the SmartScreen warning once the certificate has reputation.

## 9. Verifying a release

From any machine, right after publishing (automate 1–2 in the workflow):

1. Latest points at the new tag:
   `curl -sI https://github.com/tunwinlat/muskeg-hub/releases/latest | grep -i '^location:'`
   → `…/releases/tag/vX.Y.Z`.
2. Feeds and hashes:
   ```bash
   base=https://github.com/tunwinlat/muskeg-hub/releases/latest/download
   curl -fsSL $base/latest.yml; curl -fsSL $base/latest-linux.yml
   curl -fsSLO $base/Muskeg-Hub-x86_64.AppImage
   openssl dgst -sha512 -binary Muskeg-Hub-x86_64.AppImage | base64 -w0   # = sha512 in latest-linux.yml
   ```

From an installed app (first done with 1.0.1 → 1.0.2):

3. Install the previous version (Windows: run `Muskeg-Hub-x64.exe`; Linux: `chmod +x` the AppImage
   and run it, or use `scripts/install-app.sh`). Start it with `--debug` to get updater logs in
   `<userData>/logs/main.log` (`%APPDATA%\Muskeg Hub\logs\` on Windows, `~/.config/Muskeg Hub/logs/`
   on Linux; installs from before the rebrand may still use the `Craft Agents` folder).
4. Settings → About → Check for updates (or wait about 10 seconds after launch). Expected:
   requests to `github.com/tunwinlat/muskeg-hub/releases.atom`, `…/releases/latest` and
   `…/releases/download/vX.Y.Z/latest.yml` (or `latest-linux.yml`); the new version is found and
   downloads with progress, into `%LOCALAPPDATA%\muskeg-hub-updater\pending\` (Windows) or
   `~/.cache/muskeg-hub-updater/pending/` (Linux).
5. Restart to update. Expected: the app restarts as X.Y.Z (Settings → About), same install directory
   (`%LOCALAPPDATA%\Programs\muskeg-hub\` on Windows; same AppImage path on Linux), settings,
   workspaces and sessions intact, What's New shows the X.Y.Z notes.
6. A machine already on X.Y.Z reports "up to date". A machine with `MUSKEG_DISABLE_UPDATES=1`, a
   macOS build, a deb/tar run or a dev build makes no update requests at all.

For 1.0.1 itself (nothing older can update to it): steps 1–2, plus a fresh install of each
installer, and step 6 ("up to date") on the installed 1.0.1.

## 10. Rolling back a bad release

electron-updater never downgrades, so users who already installed a bad version stay on it until a
newer version ships. Rolling back means stopping the spread, then fixing forward.

1. **Stop the spread** (takes effect at the next check, at most about 6 hours later): on the
   releases page, edit the previous good release and tick **Set as the latest release**
   (`gh release edit vPREV --latest`). Apps now see vPREV as latest: anyone below it can still update
   to it, nobody updates to the bad version, and apps already on the bad version see nothing newer.
   Optionally also mark the bad release as a prerelease (`gh release edit vBAD --prerelease`) so it
   can't be re-marked Latest by accident.
2. Don't delete `latest.yml`/`latest-linux.yml` from a release that is still marked Latest: every
   app would show an update error ("Cannot find latest.yml"). Re-mark Latest first. Deleting the bad
   release's installers afterwards is optional (it stops manual downloads); deleting the whole release
   is also fine once another release is Latest. Keep the tag, and never reuse its version.
3. **Fix forward:** release `X.Y.(Z+1)` with the fix through the normal process. It becomes Latest
   and updates everyone, including users on the bad version.
4. An app already stuck on a bad version that can't update: reinstall the good version manually
   (Windows: run the older installer, which installs over it; Linux: replace the AppImage).

Staged rollout (optional, not used for 1.0.1): adding `stagingPercentage: 10` to a release's
`latest.yml`/`latest-linux.yml` (re-upload the edited file, nothing else changes) offers the update to
roughly 10% of installs; raise it or remove the line to reach everyone.

## 11. Install identity (never change)

These values let version N update to N+1 in place. Changing any of them makes an update install as a
separate app, orphan downloaded updates or break the install scripts.
`scripts/release/__tests__/install-identity.test.ts` guards them.

| What | Value | Comes from |
|---|---|---|
| appId / Windows AppUserModelID | `ca.pocotech.muskeg-hub` | `appId` |
| Product / exe name | `Muskeg Hub` / `Muskeg Hub.exe` | `productName` |
| NSIS GUID (uninstall and install-location registry keys) | `634936fb-d71a-5523-a5ac-e81b481947e7` | `nsis.guid` (pinned; equals electron-builder's UUID v5 of the appId) |
| Windows install dir | `%LOCALAPPDATA%\Programs\muskeg-hub` | `extraMetadata.name` (one-click per-user NSIS uses the package name) |
| Updater cache dir | `%LOCALAPPDATA%\muskeg-hub-updater`, `~/.cache/muskeg-hub-updater` | `extraMetadata.name` → `updaterCacheDirName` in `app-update.yml` |
| Linux executable / desktop file | `muskeg-hub` / `muskeg-hub.desktop` | `linux.executableName`, `desktopName` |
| Artifact names | `Muskeg-Hub-x64.exe`, `Muskeg-Hub-x86_64.AppImage` | `artifactName: Muskeg-Hub-${arch}.${ext}` |
| Feed | GitHub `tunwinlat/muskeg-hub`, `v` tags | `publish` |

Why the package name is pinned with `extraMetadata.name`: without it electron-builder uses the
workspace name `@craft-agent/electron`, which becomes `@craft-agentelectron` for both the install
dir and the cache dir. Those are the same paths an upstream Craft Agents install uses, so the two
apps would overwrite each other's files.

Uninstall vs update on Windows: `nsis.deleteAppDataOnUninstall: true` removes
`%APPDATA%\Muskeg Hub` and `%APPDATA%\muskeg-hub` on a real uninstall only. During an update the
new installer runs the old uninstaller with `--updated`, which skips the deletion. User data in
`~/.craft-agent` is never touched by the installer or uninstaller.

Installs made before 1.0.1 with the same appId (local builds of the fork) keep their old install
directory: the installer reuses the `InstallLocation` it recorded under the same GUID.

## 12. Troubleshooting

| Symptom (app log / UI) | Likely cause | Fix |
|---|---|---|
| `Cannot find latest.yml in the latest release artifacts` | Release marked Latest has no yml (uploaded after publishing, or deleted) | Upload the yml, or re-mark a complete release as Latest |
| `sha512 checksum mismatch` | Installer changed after the build (re-signed, re-uploaded from another build) | Re-upload the installer and yml from the same build |
| `Unable to find latest version on GitHub` | No published, non-prerelease release is marked Latest | Mark one Latest |
| `New version X is not signed by the application owner` | A `publisherName` reached `app-update.yml` while builds are unsigned | Remove it; release a fixed version (affected installs must reinstall manually) |
| Windows app updates but ends up installed twice | appId, GUID or install-dir name changed | Revert to the values in section 11 |
| Linux "updates not supported" | App not run as an AppImage (`APPIMAGE` unset), e.g. extracted or deb | Run the AppImage itself |
