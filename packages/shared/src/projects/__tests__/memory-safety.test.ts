/**
 * MEMORY.md is read into every project session's system prompt and appended to by many sessions
 * (security retest S14): never follow a planted symlink, never read an unbounded file.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendProjectMemoryEntry, createProject, getProjectMemoryPath, loadProjectMemory } from '../storage.ts';
import { appendTextNoFollow, MEMORY_MAX_READ_BYTES, readTextNoFollow, UnsafeFileError } from '../safe-file.ts';

let temp: string;
let root: string;
let slug: string;
let memory: string;
let victim: string;

beforeEach(() => {
  temp = mkdtempSync(join(tmpdir(), 'memory-safety-'));
  root = join(temp, 'ws');
  slug = createProject(root, { name: 'Mem' }).slug;
  memory = getProjectMemoryPath(root, slug);
  victim = join(temp, 'victim.txt');
  writeFileSync(victim, 'SECRET-FROM-ELSEWHERE\n');
});
afterEach(() => rmSync(temp, { recursive: true, force: true }));

describe('loadProjectMemory', () => {
  it('reads a regular file as before', () => {
    writeFileSync(memory, '## note\n\nhello\n');
    expect(loadProjectMemory(root, slug)).toBe('## note\n\nhello\n');
  });

  it('does not follow a symlink planted at MEMORY.md', () => {
    symlinkSync(victim, memory);
    expect(loadProjectMemory(root, slug)).toBeNull();
    expect(readTextNoFollow(memory)).toEqual({ text: null, problem: 'symlink' });
  });

  it('does not read a hard link to a file elsewhere (nlink > 1)', () => {
    linkSync(victim, memory);
    expect(loadProjectMemory(root, slug)).toBeNull();
    expect(readTextNoFollow(memory)).toEqual({ text: null, problem: 'hardlink' });
    rmSync(victim);
    expect(loadProjectMemory(root, slug)).toBe('SECRET-FROM-ELSEWHERE\n');
  });

  it('does not read a dangling symlink, a directory or a FIFO-like non-file', () => {
    symlinkSync(join(temp, 'missing'), memory);
    expect(loadProjectMemory(root, slug)).toBeNull();
    rmSync(memory);
    mkdirSync(memory);
    expect(loadProjectMemory(root, slug)).toBeNull();
    expect(readTextNoFollow(memory).problem).toBe('not_file');
  });

  it('a huge file is read as its start and end only, never whole', () => {
    const marker = (i: number) => `MARK${String(i).padStart(4, '0')}`;
    const lines = Array.from({ length: 80_000 }, (_, i) => `${marker(i)} ${'x'.repeat(40)}`).join('\n'); // ~4 MB
    writeFileSync(memory, lines);
    expect(statSync(memory).size).toBeGreaterThan(MEMORY_MAX_READ_BYTES * 10);
    const read = readTextNoFollow(memory);
    expect(read.truncated).toBe(true);
    expect(Buffer.byteLength(read.text!)).toBeLessThan(MEMORY_MAX_READ_BYTES + 200);
    expect(read.text).toContain('MARK0000');
    expect(read.text).toContain('MARK79999');
    expect(read.text).not.toContain('MARK40000');
    expect(read.text).toMatch(/bytes of this file were not read/);
    // The prompt still gets a (token-capped) head and tail
    const loaded = loadProjectMemory(root, slug)!;
    expect(loaded).toContain('MARK0000');
    expect(loaded).toContain('MARK79999');
    expect(loaded.length).toBeLessThan(40_000);
  });
});

describe('appendProjectMemoryEntry', () => {
  it('appends with the same separators as before', () => {
    appendProjectMemoryEntry(root, slug, 'first', 'one');
    appendProjectMemoryEntry(root, slug, 'second', 'two');
    expect(readFileSync(memory, 'utf-8')).toBe('## first\n\none\n\n## second\n\ntwo\n');
    writeFileSync(memory, 'no trailing newline');
    appendProjectMemoryEntry(root, slug, 'third', 'three');
    expect(readFileSync(memory, 'utf-8')).toBe('no trailing newline\n\n## third\n\nthree\n');
  });

  it('refuses to write through a symlink and leaves the target untouched', () => {
    symlinkSync(victim, memory);
    expect(() => appendProjectMemoryEntry(root, slug, 'h', 'note')).toThrow(UnsafeFileError);
    expect(() => appendProjectMemoryEntry(root, slug, 'h', 'note')).toThrow(/symbolic link/);
    expect(readFileSync(victim, 'utf-8')).toBe('SECRET-FROM-ELSEWHERE\n');
  });

  it('refuses a hard-linked MEMORY.md and leaves the linked file unchanged', () => {
    linkSync(victim, memory);
    expect(() => appendProjectMemoryEntry(root, slug, 'h', 'note')).toThrow(UnsafeFileError);
    expect(() => appendProjectMemoryEntry(root, slug, 'h', 'note')).toThrow(/hard link/);
    expect(readFileSync(victim, 'utf-8')).toBe('SECRET-FROM-ELSEWHERE\n');
    expect(readFileSync(memory, 'utf-8')).toBe('SECRET-FROM-ELSEWHERE\n');
  });

  it('refuses a dangling symlink without creating its target', () => {
    const target = join(temp, 'created-by-attacker-target');
    symlinkSync(target, memory);
    expect(() => appendProjectMemoryEntry(root, slug, 'h', 'note')).toThrow(/symbolic link/);
    expect(existsSync(target)).toBe(false);
  });

  it('refuses a directory at MEMORY.md', () => {
    mkdirSync(memory);
    expect(() => appendProjectMemoryEntry(root, slug, 'h', 'note')).toThrow(/not a regular file/);
  });

  it('does not read the whole file to append', () => {
    writeFileSync(memory, 'x'.repeat(5_000_000));
    const started = Date.now();
    appendProjectMemoryEntry(root, slug, 'h', 'note');
    expect(Date.now() - started).toBeLessThan(500);
    expect(readFileSync(memory, 'utf-8').endsWith('\n\n## h\n\nnote\n')).toBe(true);
  });

  it('appendTextNoFollow creates the file and reports the bytes written', () => {
    const path = join(temp, 'new.md');
    expect(appendTextNoFollow(path, last => `[${last}]é`)).toBe(Buffer.byteLength('[]é'));
    expect(appendTextNoFollow(path, last => last)).toBe(2);
    expect(readFileSync(path, 'utf-8')).toBe('[]éé'); // the last two bytes were "é"; the file was never read whole
  });
});
