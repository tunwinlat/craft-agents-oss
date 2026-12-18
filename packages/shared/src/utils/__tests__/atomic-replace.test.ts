import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renameSync } from 'node:fs';
import { rename } from 'node:fs/promises';
import {
  atomicWriteFile,
  atomicWriteFileSyncDurable,
  beginAtomicWrite,
  isAtomicWriteInFlight,
  replaceFile,
  replaceFileSync,
  setAtomicReplaceOpsForTests,
} from '../atomic-replace.ts';
import { atomicWriteFileSync } from '../files.ts';

// Issue #185: replacing a file must never delete the old one first, so a kill at any point
// leaves the previous contents (or the new ones), never neither.

function errno(code: string): NodeJS.ErrnoException {
  const error = new Error(`${code}: simulated`) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

describe('atomic replace', () => {
  let dir: string;
  let target: string;
  let restore: (() => void) | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'atomic-replace-'));
    target = join(dir, 'data.txt');
    writeFileSync(target, 'old contents');
  });
  afterEach(() => {
    restore?.();
    restore = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  it('replaces the target with the new contents', async () => {
    await atomicWriteFile(target, 'new contents');
    expect(readFileSync(target, 'utf-8')).toBe('new contents');
    expect(existsSync(`${target}.tmp`)).toBe(false);
  });

  it('sync variant replaces the target too', () => {
    atomicWriteFileSyncDurable(target, 'new contents');
    expect(readFileSync(target, 'utf-8')).toBe('new contents');
    expect(existsSync(`${target}.tmp`)).toBe(false);
  });

  it('atomicWriteFileSync (shared writer) replaces the target and leaves no temp file', () => {
    atomicWriteFileSync(target, 'via shared writer');
    expect(readFileSync(target, 'utf-8')).toBe('via shared writer');
    expect(readdirSync(dir)).toEqual(['data.txt']);
  });

  describe('a crash after the temp write (the rename throws)', () => {
    it('async: the target keeps its previous contents; the new data waits in the temp file', async () => {
      restore = setAtomicReplaceOpsForTests({ rename: async () => { throw errno('EIO'); } });
      await expect(atomicWriteFile(target, 'new contents')).rejects.toThrow('EIO');
      expect(readFileSync(target, 'utf-8')).toBe('old contents');
      expect(readFileSync(`${target}.tmp`, 'utf-8')).toBe('new contents');
    });

    it('sync: the target keeps its previous contents', () => {
      restore = setAtomicReplaceOpsForTests({ renameSync: () => { throw errno('EIO'); } });
      expect(() => atomicWriteFileSyncDurable(target, 'new contents')).toThrow('EIO');
      expect(readFileSync(target, 'utf-8')).toBe('old contents');
    });

    it('atomicWriteFileSync cleans its unique temp file up and keeps the old contents', () => {
      restore = setAtomicReplaceOpsForTests({ renameSync: () => { throw errno('EIO'); } });
      expect(() => atomicWriteFileSync(target, 'new contents')).toThrow('EIO');
      expect(readFileSync(target, 'utf-8')).toBe('old contents');
      expect(readdirSync(dir)).toEqual(['data.txt']);
    });

    it('the target is never missing while the rename runs', async () => {
      let existedAtRename: boolean | undefined;
      restore = setAtomicReplaceOpsForTests({
        rename: async (from, to) => { existedAtRename = existsSync(to); await rename(from, to); },
      });
      await atomicWriteFile(target, 'new contents');
      expect(existedAtRename).toBe(true);
    });
  });

  describe('Windows rename refusals', () => {
    it('retries EPERM twice, then replaces the file; the target is never deleted', async () => {
      let calls = 0;
      const targetPresent: boolean[] = [];
      restore = setAtomicReplaceOpsForTests({
        rename: async (from, to) => {
          calls++;
          targetPresent.push(existsSync(to));
          if (calls <= 2) throw errno('EPERM');
          await rename(from, to);
        },
      });
      writeFileSync(`${target}.tmp`, 'new contents');
      await replaceFile(`${target}.tmp`, target, { platform: 'win32', retryDelaysMs: [1, 1, 1] });
      expect(calls).toBe(3);
      expect(targetPresent).toEqual([true, true, true]);
      expect(readFileSync(target, 'utf-8')).toBe('new contents');
    });

    it('sync: retries EBUSY then EACCES, then replaces the file', () => {
      const codes = ['EBUSY', 'EACCES'];
      let calls = 0;
      restore = setAtomicReplaceOpsForTests({
        renameSync: (from, to) => {
          calls++;
          const code = codes.shift();
          if (code) throw errno(code);
          renameSync(from, to);
        },
      });
      writeFileSync(`${target}.tmp`, 'new contents');
      replaceFileSync(`${target}.tmp`, target, { platform: 'win32', retryDelaysMs: [1, 1, 1] });
      expect(calls).toBe(3);
      expect(readFileSync(target, 'utf-8')).toBe('new contents');
    });

    it('gives up after the bounded retries and leaves the target as it was', async () => {
      let calls = 0;
      restore = setAtomicReplaceOpsForTests({ rename: async () => { calls++; throw errno('EPERM'); } });
      writeFileSync(`${target}.tmp`, 'new contents');
      await expect(replaceFile(`${target}.tmp`, target, { platform: 'win32', retryDelaysMs: [1, 1] })).rejects.toThrow('EPERM');
      expect(calls).toBe(3); // first try + 2 retries
      expect(readFileSync(target, 'utf-8')).toBe('old contents');
    });

    it('does not retry other errors, nor EPERM on other platforms', async () => {
      let calls = 0;
      restore = setAtomicReplaceOpsForTests({ rename: async () => { calls++; throw errno('EPERM'); } });
      await expect(replaceFile(`${target}.tmp`, target, { platform: 'linux', retryDelaysMs: [1, 1] })).rejects.toThrow('EPERM');
      expect(calls).toBe(1);

      calls = 0;
      restore();
      restore = setAtomicReplaceOpsForTests({ rename: async () => { calls++; throw errno('ENOSPC'); } });
      await expect(replaceFile(`${target}.tmp`, target, { platform: 'win32', retryDelaysMs: [1, 1] })).rejects.toThrow('ENOSPC');
      expect(calls).toBe(1);
    });
  });

  describe('in-flight registry', () => {
    it('marks a target while a write to it runs, and counts overlapping writers', async () => {
      expect(isAtomicWriteInFlight(target)).toBe(false);
      let seen: boolean | undefined;
      restore = setAtomicReplaceOpsForTests({
        rename: async (from, to) => { seen = isAtomicWriteInFlight(to); await rename(from, to); },
      });
      await atomicWriteFile(target, 'x');
      expect(seen).toBe(true);
      expect(isAtomicWriteInFlight(target)).toBe(false);

      const endA = beginAtomicWrite(target);
      const endB = beginAtomicWrite(target);
      endA();
      endA(); // idempotent
      expect(isAtomicWriteInFlight(target)).toBe(true);
      endB();
      expect(isAtomicWriteInFlight(target)).toBe(false);
    });

    it('clears the mark when the write fails', async () => {
      restore = setAtomicReplaceOpsForTests({ rename: async () => { throw errno('EIO'); } });
      await expect(atomicWriteFile(target, 'x')).rejects.toThrow('EIO');
      expect(isAtomicWriteInFlight(target)).toBe(false);
    });
  });

  it('writes into a directory that exists only (no stray files) and creates no directories', async () => {
    const missing = join(dir, 'nope', 'file.txt');
    await expect(atomicWriteFile(missing, 'x')).rejects.toThrow();
    expect(existsSync(join(dir, 'nope'))).toBe(false);
    mkdirSync(join(dir, 'nope'));
    await atomicWriteFile(missing, 'x');
    expect(readFileSync(missing, 'utf-8')).toBe('x');
  });
});
