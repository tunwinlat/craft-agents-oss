import { describe, expect, it } from 'bun:test';
import { existsSync, readdirSync } from 'fs';
import { join } from 'path';
import {
  buildFallbackReleaseNote,
  buildReleaseNotesList,
  compareVersionsAsc,
  getCombinedReleaseNotes,
  getLatestReleaseVersion,
  getReleaseNotesList,
  getReleaseUrl,
  isReleaseNoteFilename,
  readReleaseNotesDir,
} from './index.ts';
import { getAppVersion } from '../version/index.ts';
import sharedPkg from '../../package.json';
import electronPkg from '../../../../apps/electron/package.json';

const BUNDLED_NOTES_DIR = join(import.meta.dir, '..', '..', '..', '..', 'apps', 'electron', 'resources', 'release-notes');

function notes(...versions: string[]): Record<string, string> {
  return Object.fromEntries(versions.map(v => [`${v}.md`, `# v${v}\n\n- note for ${v}\n`]));
}

describe('release notes loader', () => {
  it('treats only X.Y.Z.md files as release notes', () => {
    expect(isReleaseNoteFilename('0.13.1.md')).toBe(true);
    expect(isReleaseNoteFilename('10.0.12.md')).toBe(true);
    // next.md is the pending-notes template that ships alongside the versioned files.
    expect(isReleaseNoteFilename('next.md')).toBe(false);
    expect(isReleaseNoteFilename('README.md')).toBe(false);
    expect(isReleaseNoteFilename('0.13.md')).toBe(false);
    expect(isReleaseNoteFilename('0.13.1.md.bak')).toBe(false);
    expect(isReleaseNoteFilename('v0.13.1.md')).toBe(false);
  });

  it('never surfaces a non-semver version in the What\'s New list (pinned to the real bundle)', () => {
    // Pinned to the absolute bundle path: the default loader resolves from process.cwd(),
    // which finds nothing when tests run from the repo root.
    const bundled = readReleaseNotesDir(BUNDLED_NOTES_DIR);
    expect(Object.keys(bundled)).not.toContain('next.md');
    for (const note of buildReleaseNotesList(bundled, '99.0.0')) {
      expect(note.version).toMatch(/^\d+\.\d+\.\d+$/);
    }
  });
});

describe('compareVersionsAsc', () => {
  it('orders numerically, not lexically', () => {
    expect(compareVersionsAsc('1.0.10', '1.0.9')).toBeGreaterThan(0);
    expect(compareVersionsAsc('0.16.3', '1.0.0')).toBeLessThan(0);
    expect(compareVersionsAsc('1.0.1', '1.0.1')).toBe(0);
  });

  it('sorts a prerelease before its release and ignores build metadata', () => {
    expect(compareVersionsAsc('1.1.0-beta.1', '1.1.0')).toBeLessThan(0);
    expect(compareVersionsAsc('1.1.0-beta.1', '1.0.9')).toBeGreaterThan(0);
    expect(compareVersionsAsc('1.0.1+abc', '1.0.1')).toBe(0);
  });
});

describe('What\'s New keyed to the running version', () => {
  it('latest version is the running version, not the newest file', () => {
    expect(getLatestReleaseVersion('1.0.1')).toBe('1.0.1');
    expect(getLatestReleaseVersion()).toBe(getAppVersion());
  });

  it('shows the running version first, then older notes newest-first', () => {
    const list = buildReleaseNotesList(notes('1.0.0', '1.0.2', '1.0.1'), '1.0.2');
    expect(list.map(n => n.version)).toEqual(['1.0.2', '1.0.1', '1.0.0']);
  });

  it('never shows notes newer than the running version', () => {
    const list = buildReleaseNotesList(notes('1.0.1', '1.0.2', '1.1.0'), '1.0.1');
    expect(list.map(n => n.version)).toEqual(['1.0.1']);
  });

  it('never shows upstream 0.x notes, even if present (e.g. a stale fallback dir)', () => {
    const list = buildReleaseNotesList(notes('0.16.3', '0.2.30', '1.0.1'), '1.0.1');
    expect(list.map(n => n.version)).toEqual(['1.0.1']);
  });

  it('ignores non-note files such as next.md', () => {
    const list = buildReleaseNotesList({ ...notes('1.0.1'), 'next.md': '# pending' }, '1.0.1');
    expect(list.map(n => n.version)).toEqual(['1.0.1']);
  });

  it('puts a fallback entry first when the running version has no note', () => {
    const list = buildReleaseNotesList(notes('1.0.0', '1.0.1', '1.0.3'), '1.0.2');
    expect(list.map(n => n.version)).toEqual(['1.0.2', '1.0.1', '1.0.0']);
    expect(list[0]).toEqual(buildFallbackReleaseNote('1.0.2'));
    expect(list[0]!.content.startsWith('# v1.0.2\n')).toBe(true);
    expect(list[0]!.content).toContain('https://github.com/tunwinlat/muskeg-hub/releases/tag/v1.0.2');
  });

  it('returns only the fallback when no notes exist at all', () => {
    expect(buildReleaseNotesList({}, '1.0.1')).toEqual([buildFallbackReleaseNote('1.0.1')]);
  });

  it('caps the list at 10 entries, current first', () => {
    const versions = Array.from({ length: 15 }, (_, i) => `1.0.${i}`);
    const list = buildReleaseNotesList(notes(...versions), '1.0.14');
    expect(list).toHaveLength(10);
    expect(list[0]!.version).toBe('1.0.14');
    expect(list[9]!.version).toBe('1.0.5');
  });

  it('a prerelease build gets a fallback and never sees its own final release note', () => {
    const list = buildReleaseNotesList(notes('1.0.1', '1.1.0'), '1.1.0-beta.1');
    expect(list.map(n => n.version)).toEqual(['1.1.0-beta.1', '1.0.1']);
    expect(list[0]!.content).toContain(getReleaseUrl('1.1.0-beta.1'));
  });

  it('combined markdown starts with the running version (fallback for an unreleased version)', () => {
    const combined = getCombinedReleaseNotes('99.0.0');
    expect(combined.startsWith('# v99.0.0\n')).toBe(true);
    expect(combined).not.toMatch(/^# v0\./m);
  });
});

describe('bundled release notes (apps/electron/resources/release-notes)', () => {
  const files = existsSync(BUNDLED_NOTES_DIR) ? readdirSync(BUNDLED_NOTES_DIR) : [];

  it('contains no upstream 0.x notes (they live in docs/upstream-release-notes/)', () => {
    expect(files.filter(f => /^0\.\d+\.\d+\.md$/.test(f))).toEqual([]);
  });

  // Requires the version bump and the matching note (release branch + notes branch).
  it('contains a note for the package version, shown first in What\'s New', () => {
    expect(files).toContain(`${sharedPkg.version}.md`);
    const list = buildReleaseNotesList(readReleaseNotesDir(BUNDLED_NOTES_DIR), sharedPkg.version);
    expect(list[0]!.version).toBe(sharedPkg.version);
    expect(list[0]).not.toEqual(buildFallbackReleaseNote(sharedPkg.version));
  });
});

describe('app version sources agree', () => {
  // Shared getAppVersion() (What's New, UpdateInfo.currentVersion) reads packages/shared/package.json;
  // Electron app.getVersion() (electron-updater, installer) reads apps/electron/package.json.
  it('packages/shared and apps/electron package.json versions match', () => {
    expect(electronPkg.version).toBe(sharedPkg.version);
    expect(getAppVersion()).toBe(sharedPkg.version);
  });
});
