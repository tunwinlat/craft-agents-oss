/**
 * Release Notes Utilities
 *
 * Loads release notes from bundled assets and syncs them to ~/.craft-agent/release-notes/.
 * Follows the same pattern as docs/index.ts.
 *
 * Source content lives in apps/electron/resources/release-notes/*.md.
 *
 * What's New is keyed to the RUNNING app version (getAppVersion()):
 * - getLatestReleaseVersion() returns the running version, so the "unseen" dot shows once after
 *   every upgrade.
 * - The list shows the running version's note first, then older Muskeg Hub notes (>= 1.0.0),
 *   newest first, max 10. Notes newer than the running version are never shown.
 * - If the running version has no note, a fallback entry linking the GitHub release comes first.
 * Upstream Craft Agents notes (0.x) live in docs/upstream-release-notes/ and are not shipped.
 */

import { join } from 'path';
import { existsSync, mkdirSync, writeFileSync, readdirSync, readFileSync, unlinkSync } from 'fs';
import { getBundledAssetsDir } from '../utils/paths.ts';
import { debug } from '../utils/debug.ts';
import { CONFIG_DIR } from '../config/paths.ts';
import { getAppVersion } from '../version/index.ts';
import { PROJECT_URL } from '../branding.ts';

const RELEASE_NOTES_DIR = join(CONFIG_DIR, 'release-notes');

let releaseNotesInitialized = false;

/**
 * Only versioned files (`X.Y.Z.md`) are release notes. The resources folder also
 * ships `next.md`, the pending-notes template that accumulates bullets between
 * releases; without this filter it loaded as version "next", was synced to
 * ~/.craft-agent/release-notes/, and hit the semver sort as NaN.
 */
const RELEASE_NOTE_FILENAME = /^\d+\.\d+\.\d+\.md$/;

export function isReleaseNoteFilename(filename: string): boolean {
  return RELEASE_NOTE_FILENAME.test(filename);
}

function getAssetsDir(): string {
  return getBundledAssetsDir('release-notes')
    ?? join(process.cwd(), 'resources', 'release-notes');
}

/** Directory the notes are read from: the bundle, or the synced copy as fallback. */
function resolveNotesSourceDir(): string {
  // Try bundled assets first, fall back to ~/.craft-agent/release-notes/
  // (Docker/remote server may not have CRAFT_BUNDLED_ASSETS_ROOT set,
  // but initializeReleaseNotes() copies files to the config dir at startup).
  // The fallback dir can hold notes synced by other app versions; the version
  // window in buildReleaseNotesList() keeps those out of the UI.
  const assetsDir = getAssetsDir();
  return existsSync(assetsDir) ? assetsDir : RELEASE_NOTES_DIR;
}

/** Read every X.Y.Z.md in `dir` into a { filename → content } map. */
export function readReleaseNotesDir(dir: string): Record<string, string> {
  const notes: Record<string, string> = {};

  let files: string[];
  try {
    files = existsSync(dir) ? readdirSync(dir).filter(isReleaseNoteFilename) : [];
  } catch {
    console.warn(`[release-notes] Could not read release notes dir: ${dir}`);
    return notes;
  }

  for (const filename of files) {
    const filePath = join(dir, filename);
    try {
      notes[filename] = readFileSync(filePath, 'utf-8');
    } catch (error) {
      console.error(`[release-notes] Failed to load ${filename}:`, error);
    }
  }

  return notes;
}

let _bundledNotes: Record<string, string> | null = null;

let _bundledNotesDir: string | null = null;

function getBundledReleaseNotes(): Record<string, string> {
  if (_bundledNotes === null) {
    _bundledNotesDir = resolveNotesSourceDir();
    _bundledNotes = readReleaseNotesDir(_bundledNotesDir);
  }
  return _bundledNotes;
}

/** Test hook: forget the cached notes and the init flag. */
export function __resetReleaseNotesForTests(): void {
  _bundledNotes = null;
  _bundledNotesDir = null;
  releaseNotesInitialized = false;
}

/**
 * Initialize release notes directory with bundled content.
 * Call at app startup alongside initializeDocs().
 */
export function initializeReleaseNotes(): void {
  if (releaseNotesInitialized) return;
  releaseNotesInitialized = true;

  if (!existsSync(RELEASE_NOTES_DIR)) {
    mkdirSync(RELEASE_NOTES_DIR, { recursive: true });
  }

  const bundledNotes = getBundledReleaseNotes();
  // Without a bundle the notes were read from RELEASE_NOTES_DIR itself; nothing to sync.
  if (_bundledNotesDir === RELEASE_NOTES_DIR) return;

  for (const [filename, content] of Object.entries(bundledNotes)) {
    const notePath = join(RELEASE_NOTES_DIR, filename);
    writeFileSync(notePath, content, 'utf-8');
  }

  // Older builds synced upstream Craft Agents notes (0.x) here. They are no longer bundled;
  // delete them so the fallback path can't show them. Notes >= 1.0.0 synced by other app
  // versions stay (they're filtered by version at read time).
  let pruned = 0;
  try {
    for (const filename of readdirSync(RELEASE_NOTES_DIR)) {
      if (!isReleaseNoteFilename(filename) || filename in bundledNotes) continue;
      if (compareVersionsAsc(parseVersion(filename), MIN_NOTE_VERSION) >= 0) continue;
      try {
        unlinkSync(join(RELEASE_NOTES_DIR, filename));
        pruned++;
      } catch {
        // Best effort: the version filter still hides it.
      }
    }
  } catch {
    // Directory unreadable: the version filter still applies.
  }

  debug(`[release-notes] Synced ${Object.keys(bundledNotes).length} release notes, pruned ${pruned} stale`);
}

/**
 * Parse version from filename (e.g., "1.0.1.md" → "1.0.1").
 */
function parseVersion(filename: string): string {
  return filename.replace(/\.md$/, '');
}

/** Oldest note version that belongs to Muskeg Hub (upstream Craft Agents notes are 0.x). */
export const MIN_NOTE_VERSION = '1.0.0';

interface ParsedVersion {
  core: [number, number, number];
  prerelease: boolean;
}

function parseSemver(version: string): ParsedVersion {
  const [core = '', ...rest] = version.trim().replace(/^v/, '').split('+')[0]!.split('-');
  const parts = core.split('.').map(n => Number.parseInt(n, 10));
  return {
    core: [parts[0] || 0, parts[1] || 0, parts[2] || 0],
    prerelease: rest.length > 0,
  };
}

/**
 * Ascending semver comparison (negative ⇒ a < b). A prerelease sorts before its release
 * (1.1.0-beta.1 < 1.1.0); prerelease identifiers are not compared further.
 */
export function compareVersionsAsc(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  for (let i = 0; i < 3; i++) {
    if (pa.core[i] !== pb.core[i]) return pa.core[i]! - pb.core[i]!;
  }
  if (pa.prerelease !== pb.prerelease) return pa.prerelease ? -1 : 1;
  return 0;
}

/** Maximum number of release notes to display in the UI. */
const MAX_DISPLAY_NOTES = 10;

export interface ReleaseNote {
  version: string;
  content: string;
}

/** URL of the GitHub release for a version (tag format `v<version>`). */
export function getReleaseUrl(version: string): string {
  return `${PROJECT_URL}/releases/tag/v${version}`;
}

/** Placeholder shown first when the running version has no bundled note. */
export function buildFallbackReleaseNote(version: string): ReleaseNote {
  return {
    version,
    content: `# v${version}\n\nRelease notes for this version aren't bundled with the app. See the [v${version} release on GitHub](${getReleaseUrl(version)}).\n`,
  };
}

/**
 * Pure list builder: the running version's note (or the fallback) first, then older notes
 * in [MIN_NOTE_VERSION, appVersion], newest first, at most MAX_DISPLAY_NOTES entries.
 */
export function buildReleaseNotesList(notes: Record<string, string>, appVersion: string): ReleaseNote[] {
  const eligible = Object.entries(notes)
    .filter(([filename]) => isReleaseNoteFilename(filename))
    .map(([filename, content]) => ({ version: parseVersion(filename), content }))
    .filter(n =>
      compareVersionsAsc(n.version, MIN_NOTE_VERSION) >= 0 &&
      compareVersionsAsc(n.version, appVersion) <= 0,
    )
    .sort((a, b) => compareVersionsAsc(b.version, a.version));

  const hasCurrent = eligible[0] !== undefined && compareVersionsAsc(eligible[0].version, appVersion) === 0;
  const list = hasCurrent ? eligible : [buildFallbackReleaseNote(appVersion), ...eligible];
  return list.slice(0, MAX_DISPLAY_NOTES);
}

/**
 * Release notes for What's New, keyed to the running version. `appVersion` is injectable for tests.
 */
export function getReleaseNotesList(appVersion: string = getAppVersion()): ReleaseNote[] {
  return buildReleaseNotesList(getBundledReleaseNotes(), appVersion);
}

/**
 * The version What's New is "about": always the running app version, so the unseen dot
 * appears once after every upgrade (AppShell compares it with the last-seen version).
 */
export function getLatestReleaseVersion(appVersion: string = getAppVersion()): string | undefined {
  return appVersion;
}

/**
 * All displayed release notes combined into one markdown string, separated by horizontal rules.
 */
export function getCombinedReleaseNotes(appVersion: string = getAppVersion()): string {
  const list = getReleaseNotesList(appVersion);
  return list.map(n => {
    // Auto-inject version header if the content doesn't start with one
    if (!n.content.trimStart().startsWith('# ')) {
      return `# v${n.version}\n\n${n.content}`;
    }
    return n.content;
  }).join('\n\n---\n\n');
}
