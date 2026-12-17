/**
 * Shipped agent docs: every reference resolves, and renamed docs leave a pointer behind.
 *
 * Docs sync only writes files (never deletes), so a doc rename needs both halves:
 * no reference to the old name in anything we ship, and a redirect stub at the old path
 * for installs and session histories that still name it.
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import {
  DOC_REFS,
  LEGACY_DOC_REDIRECTS,
  APP_ROOT,
  buildLegacyDocStub,
  syncDocsToDir,
} from '../index.ts';

const REPO_ROOT = resolve(import.meta.dir, '../../../../..');
const BUNDLED_DOCS_DIR = join(REPO_ROOT, 'apps/electron/resources/docs');

function readBundledDocs(): Record<string, string> {
  const docs: Record<string, string> = {};
  for (const name of readdirSync(BUNDLED_DOCS_DIR)) docs[name] = readFileSync(join(BUNDLED_DOCS_DIR, name), 'utf-8');
  return docs;
}

const bundled = readBundledDocs();
const bundledNames = new Set(Object.keys(bundled));

describe('shipped docs references', () => {
  it('bundles the renamed CLI doc and not the old name', () => {
    expect(bundledNames.has('muskeg-cli.md')).toBe(true);
    for (const oldName of Object.keys(LEGACY_DOC_REDIRECTS)) {
      expect(bundledNames.has(oldName)).toBe(false);
    }
  });

  it('bundled docs name the in-session CLI muskeg-hub and mention craft-agent only as the alias', () => {
    // `craft-agent` as a command word (not the `~/.craft-agent` data folder, `@craft-agent/*` packages or paths)
    const commandWord = /(?<![.\w@/-])craft-agent(?![\w/.-])/g;
    const mentions: Record<string, number> = {};
    for (const [name, text] of Object.entries(bundled)) {
      const count = text.match(commandWord)?.length ?? 0;
      if (count > 0) mentions[name] = count;
    }
    // Only the CLI guide's single alias note may name it.
    expect(mentions).toEqual({ 'muskeg-cli.md': 1 });
    const guide = bundled['muskeg-cli.md']!;
    expect(guide.match(/^[^\n]*craft-agent[^\n]*$/m)?.[0]).toMatch(/legacy alias/);
    expect(guide).toContain('# Muskeg Hub CLI Guide (`muskeg-hub`)');
    expect(guide).toMatch(/not auto-approved/);
    // CLI-first docs point at muskeg-hub
    for (const [name, ns] of [['labels.md', 'label'], ['sources.md', 'source'], ['skills.md', 'skill'], ['automations.md', 'automation'], ['permissions.md', 'permission']] as const) {
      expect({ name, ok: bundled[name]!.includes(`muskeg-hub ${ns} --help`) }).toEqual({ name, ok: true });
    }
  });

  it('every DOC_REFS path points at a bundled doc', () => {
    for (const [key, value] of Object.entries(DOC_REFS)) {
      if (!value.endsWith('.md')) continue;
      const name = value.slice(`${APP_ROOT}/docs/`.length);
      expect({ key, exists: bundledNames.has(name) }).toEqual({ key, exists: true });
    }
  });

  it('relative markdown links and ~/.craft-agent/docs/ paths in the docs resolve', () => {
    const dangling: string[] = [];
    for (const [file, text] of Object.entries(bundled)) {
      for (const m of text.matchAll(/\]\(\.\/([A-Za-z0-9._-]+\.md)(?:#[^)]*)?\)/g)) {
        if (!bundledNames.has(m[1]!)) dangling.push(`${file} -> ${m[1]}`);
      }
      for (const m of text.matchAll(/~\/\.craft-agent\/docs\/([A-Za-z0-9._-]+\.md)/g)) {
        if (!bundledNames.has(m[1]!)) dangling.push(`${file} -> ~/.craft-agent/docs/${m[1]}`);
      }
    }
    expect(dangling).toEqual([]);
  });

  it('every doc the system prompt or docs index names exists', () => {
    const sources = [
      readFileSync(join(REPO_ROOT, 'packages/shared/src/prompts/system.ts'), 'utf-8'),
      readFileSync(join(REPO_ROOT, 'packages/shared/src/docs/index.ts'), 'utf-8'),
    ];
    const dangling: string[] = [];
    for (const text of sources) {
      for (const m of text.matchAll(/(?:docs\/|APP_ROOT\}\/docs\/)([A-Za-z0-9_-]+\.md)/g)) {
        if (!bundledNames.has(m[1]!) && !(m[1]! in LEGACY_DOC_REDIRECTS)) dangling.push(m[1]!);
      }
    }
    expect(dangling).toEqual([]);
  });

  it('nothing we ship refers to a renamed doc by its old name (except the redirect table)', () => {
    const offenders: string[] = [];
    const scan = (label: string, text: string) => {
      for (const oldName of Object.keys(LEGACY_DOC_REDIRECTS)) {
        if (text.includes(oldName)) offenders.push(`${label}: ${oldName}`);
      }
    };
    for (const [file, text] of Object.entries(bundled)) scan(`docs/${file}`, text);
    scan('prompts/system.ts', readFileSync(join(REPO_ROOT, 'packages/shared/src/prompts/system.ts'), 'utf-8'));
    scan('electron main', readFileSync(join(REPO_ROOT, 'apps/electron/src/main/index.ts'), 'utf-8'));
    // The docs index may name the old file only inside the redirect table.
    const indexSrc = readFileSync(join(REPO_ROOT, 'packages/shared/src/docs/index.ts'), 'utf-8')
      .split('\n')
      .filter((line) => !line.includes("'craft-cli.md': 'muskeg-cli.md'"))
      .join('\n');
    scan('docs/index.ts', indexSrc);
    expect(offenders).toEqual([]);
  });

  it('the redirect target of every renamed doc is bundled', () => {
    for (const target of Object.values(LEGACY_DOC_REDIRECTS)) expect(bundledNames.has(target)).toBe(true);
  });
});

describe('docs sync and renamed docs', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'docs-sync-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  it('writes every bundled doc and a stub at the old path that links to the new doc', () => {
    const count = syncDocsToDir(dir, bundled);
    expect(count).toBe(bundledNames.size);
    for (const name of bundledNames) expect(readFileSync(join(dir, name), 'utf-8')).toBe(bundled[name]!);

    for (const [oldName, newName] of Object.entries(LEGACY_DOC_REDIRECTS)) {
      const stub = readFileSync(join(dir, oldName), 'utf-8');
      expect(stub).toBe(buildLegacyDocStub(newName));
      expect(stub).toContain(`](./${newName})`);
      expect(existsSync(join(dir, newName))).toBe(true);
    }
  });

  it('replaces the full old doc left by a previous version with the stub', () => {
    const oldFull = '# Muskeg Hub CLI Guide (`craft-agent`)\n' + 'x'.repeat(5000);
    writeFileSync(join(dir, 'craft-cli.md'), oldFull);
    syncDocsToDir(dir, bundled);
    const after = readFileSync(join(dir, 'craft-cli.md'), 'utf-8');
    expect(after).not.toBe(oldFull);
    expect(after).toBe(buildLegacyDocStub('muskeg-cli.md'));
    expect(after.length).toBeLessThan(300);
  });

  it('is idempotent and leaves unrelated files alone', () => {
    writeFileSync(join(dir, 'my-notes.md'), 'mine');
    syncDocsToDir(dir, bundled);
    const first = readdirSync(dir).sort();
    syncDocsToDir(dir, bundled);
    expect(readdirSync(dir).sort()).toEqual(first);
    expect(readFileSync(join(dir, 'my-notes.md'), 'utf-8')).toBe('mine');
  });

  it('writes no stub when the new doc is not bundled (nothing to point at)', () => {
    syncDocsToDir(dir, { 'sources.md': 'x' });
    expect(existsSync(join(dir, 'craft-cli.md'))).toBe(false);
  });

  it('does not overwrite an old name that is itself bundled', () => {
    syncDocsToDir(dir, { 'craft-cli.md': 'real', 'muskeg-cli.md': 'new' });
    expect(readFileSync(join(dir, 'craft-cli.md'), 'utf-8')).toBe('real');
  });
});
