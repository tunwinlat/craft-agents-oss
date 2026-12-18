import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { additionalProtectedConfigDirs, currentProtectedReadPaths } from '../current-protected-paths.ts';
import { isProtectedReadPath } from '../protected-paths.ts';

// Home and config dirs are injected, so nothing here reads the real home.
let root: string;
let home: string;
let defaultDir: string;
let activeDir: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'craft-current-protected-')));
  home = join(root, 'home');
  defaultDir = join(home, '.craft-agent');
  activeDir = join(root, 'active');
  for (const dir of [defaultDir, activeDir]) {
    mkdirSync(join(dir, 'codex'), { recursive: true });
    mkdirSync(join(dir, 'workspaces', 'ws'), { recursive: true });
    writeFileSync(join(dir, 'config.json'), '{}');
    writeFileSync(join(dir, 'credentials.enc'), 'x');
    writeFileSync(join(dir, 'config.json.bak-2026-12-17'), '{}');
  }
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('currentProtectedReadPaths', () => {
  it('protects the default config dir too when CRAFT_CONFIG_DIR points elsewhere', () => {
    const paths = currentProtectedReadPaths({ CRAFT_CONFIG_DIR: activeDir }, home);
    for (const dir of [defaultDir, activeDir]) {
      for (const name of ['config.json', 'credentials.enc', 'codex', 'config.json.bak-2026-12-17']) {
        expect(isProtectedReadPath(join(dir, name), paths)).toBe(true);
      }
      expect(isProtectedReadPath(join(dir, 'config.json.bak-2099-01-01'), paths)).toBe(true); // absent
      expect(isProtectedReadPath(join(dir, 'workspaces', 'ws', 'notes.md'), paths)).toBe(false);
    }
  });

  it('adds nothing extra when the active dir is the default one', () => {
    expect(additionalProtectedConfigDirs(defaultDir, home)).toEqual([]);
    expect(additionalProtectedConfigDirs(activeDir, home)).toEqual([defaultDir]);
    const paths = currentProtectedReadPaths({}, home);
    expect(isProtectedReadPath(join(defaultDir, 'config.json'), paths)).toBe(true);
    expect(isProtectedReadPath(join(activeDir, 'config.json'), paths)).toBe(false);
  });

  it('treats an empty CRAFT_CONFIG_DIR as unset', () => {
    const paths = currentProtectedReadPaths({ CRAFT_CONFIG_DIR: '  ' }, home);
    expect(isProtectedReadPath(join(defaultDir, 'config.json'), paths)).toBe(true);
  });
});
