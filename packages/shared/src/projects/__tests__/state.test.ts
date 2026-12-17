/**
 * STATE.md ledger: cap, atomic replace, no-op on identical content, digest rendering.
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createProject, getProjectPath } from '../storage.ts';
import {
  PROJECT_STATE_MAX_CHARS,
  ProjectStateError,
  getProjectStatePath,
  loadProjectState,
  normalizeProjectState,
  PROJECT_STATE_MAX_READ_BYTES,
  readProjectState,
  writeProjectState,
} from '../state.ts';

let tempDir: string;
let workspaceRoot: string;
let slug: string;
let folder: string;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'project-state-test-'));
  workspaceRoot = join(tempDir, 'workspace');
  slug = createProject(workspaceRoot, { name: 'Ledger' }).slug;
  folder = getProjectPath(workspaceRoot, slug);
});
afterEach(() => rmSync(tempDir, { recursive: true, force: true }));

describe('writeProjectState', () => {
  it('writes the whole ledger, normalised, and reads it back', () => {
    const result = writeProjectState(folder, '# Goals\r\n- ship it  \r\n\r\n');
    expect(result).toEqual({ path: getProjectStatePath(folder), chars: '# Goals\n- ship it'.length, changed: true });
    expect(loadProjectState(folder)).toBe('# Goals\n- ship it\n');
  });

  it('replaces rather than appends', () => {
    writeProjectState(folder, 'first');
    writeProjectState(folder, 'second');
    expect(readFileSync(getProjectStatePath(folder), 'utf-8')).toBe('second\n');
  });

  it('leaves no temp files behind (atomic temp + rename)', () => {
    writeProjectState(folder, 'one');
    writeProjectState(folder, 'two');
    const files = readdirSync(folder);
    expect(files.filter(f => f.endsWith('.tmp'))).toEqual([]);
    expect(files).toContain('STATE.md');
  });

  it('refuses content over the cap and keeps the previous ledger', () => {
    writeProjectState(folder, 'keep me');
    const tooBig = 'x'.repeat(PROJECT_STATE_MAX_CHARS + 1);
    expect(() => writeProjectState(folder, tooBig)).toThrow(ProjectStateError);
    try {
      writeProjectState(folder, tooBig);
    } catch (e) {
      expect((e as ProjectStateError).code).toBe('too_large');
      expect((e as Error).message).toContain(`${PROJECT_STATE_MAX_CHARS + 1} characters`);
      expect((e as Error).message).toContain('Nothing was saved');
    }
    expect(loadProjectState(folder)).toBe('keep me\n');
  });

  it('accepts content exactly at the cap', () => {
    const body = 'y'.repeat(PROJECT_STATE_MAX_CHARS);
    expect(writeProjectState(folder, body).chars).toBe(PROJECT_STATE_MAX_CHARS);
  });

  it('refuses blank content', () => {
    expect(() => writeProjectState(folder, '  \n ')).toThrow(/empty/);
  });

  it('is a no-op (changed: false) for identical content, whatever the line endings', () => {
    writeProjectState(folder, 'same\n');
    const path = getProjectStatePath(folder);
    writeFileSync(path, 'same\n'); // untouched marker: file content is what we compare, not mtime
    expect(writeProjectState(folder, 'same\r\n\r\n').changed).toBe(false);
  });

  it('loadProjectState is null when missing or blank', () => {
    expect(loadProjectState(folder)).toBeNull();
    writeFileSync(getProjectStatePath(folder), '  \n');
    expect(loadProjectState(folder)).toBeNull();
  });
});

describe('normalizeProjectState', () => {
  it('folds CRLF, trims, ends with one newline', () => {
    expect(normalizeProjectState('\n a\r\nb \n\n')).toBe('a\nb\n');
    expect(normalizeProjectState('   ')).toBe('');
  });
});

describe('reading STATE.md safely', () => {
  it('refuses a symlink (and reports why) instead of reading its target', () => {
    const secret = join(tempDir, 'secret.txt');
    writeFileSync(secret, 'TOP SECRET');
    symlinkSync(secret, getProjectStatePath(folder));
    expect(readProjectState(folder)).toEqual({ state: null, problem: 'symlink' });
    expect(loadProjectState(folder)).toBeNull();
  });

  it('refuses a dangling symlink and a directory', () => {
    symlinkSync(join(tempDir, 'nowhere'), getProjectStatePath(folder));
    expect(readProjectState(folder).problem).toBe('symlink');
    rmSync(getProjectStatePath(folder));
    mkdirSync(getProjectStatePath(folder));
    expect(readProjectState(folder).problem).toBe('not_file');
  });

  it('refuses a hard link to a file elsewhere (nlink > 1), and reads it again once the link is gone', () => {
    const secret = join(tempDir, 'secret.txt');
    writeFileSync(secret, 'TOP SECRET');
    linkSync(secret, getProjectStatePath(folder));
    expect(readProjectState(folder)).toEqual({ state: null, problem: 'hardlink' });
    expect(loadProjectState(folder)).toBeNull();
    rmSync(secret);
    expect(readProjectState(folder)).toEqual({ state: 'TOP SECRET' });
  });

  it('refuses a file over the read cap without reading it', () => {
    writeFileSync(getProjectStatePath(folder), 'x'.repeat(PROJECT_STATE_MAX_READ_BYTES + 1));
    expect(readProjectState(folder)).toEqual({ state: null, problem: 'too_large' });
  });

  it('a write replaces a planted symlink rather than writing through it', () => {
    const target = join(tempDir, 'victim.txt');
    writeFileSync(target, 'untouched');
    symlinkSync(target, getProjectStatePath(folder));
    expect(writeProjectState(folder, 'real ledger').changed).toBe(true);
    expect(readFileSync(target, 'utf-8')).toBe('untouched');
    expect(readProjectState(folder)).toEqual({ state: 'real ledger\n' });
  });

  it('a missing file is not a problem', () => {
    expect(readProjectState(folder)).toEqual({ state: null });
  });
});

describe('the folder, not the config slug, decides where the file goes', () => {
  it('writes inside the folder it is given', () => {
    const other = join(tempDir, 'workspace', 'projects', 'real-folder');
    expect(writeProjectState(other, 'x').path).toBe(join(other, 'STATE.md'));
    expect(readFileSync(join(other, 'STATE.md'), 'utf-8')).toBe('x\n');
  });
});
