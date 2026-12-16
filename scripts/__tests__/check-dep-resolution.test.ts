import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkDepResolution, formatReport, lockedVersion, parseBunLock, sameVersion } from '../check-dep-resolution.ts';
import { nodeModulesDirs } from '../clean-install.ts';

let root: string;

function put(rel: string, content: unknown) {
  const p = join(root, rel);
  mkdirSync(join(p, '..'), { recursive: true });
  writeFileSync(p, typeof content === 'string' ? content : JSON.stringify(content));
}
const pkgAt = (dir: string, name: string, version: string) => put(`${dir}/package.json`, { name, version });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'dep-resolution-'));
  put('package.json', { name: 'root', workspaces: ['packages/*'], dependencies: { zod: '^4.6.7' } });
  put('packages/core/package.json', { name: '@ws/core', dependencies: { zod: '^4.6.7' } });
  // bun.lock is JSONC: trailing commas must parse.
  put('bun.lock', `{
  "lockfileVersion": 1,
  "workspaces": { "": { "name": "root" }, "packages/core": { "name": "@ws/core" }, },
  "packages": {
    "@ws/core": ["@ws/core@workspace:packages/core"],
    "zod": ["zod@4.6.7", "", {}, "sha512-x"],
    "left-pad": ["left-pad@1.3.0", "", {}, "sha512-y"],
    "@scope/lib": ["@scope/lib@2.0.0", "", {}, "sha512-z"],
    "left-pad/zod": ["zod@4.3.6", "", {}, "sha512-w"],
  }
}
`);
  pkgAt('node_modules/zod', 'zod', '4.6.7');
  pkgAt('node_modules/left-pad', 'left-pad', '1.3.0');
  pkgAt('node_modules/@scope/lib', '@scope/lib', '2.0.0');
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('checkDepResolution', () => {
  it('reports nothing for an install that matches bun.lock (incl. a lock-listed nested copy)', () => {
    pkgAt('node_modules/left-pad/node_modules/zod', 'zod', '4.3.6');
    const r = checkDepResolution(root);
    expect(r.findings).toEqual([]);
    expect(r.scannedPackages).toBe(4);
  });

  it('flags a stale workspace-local zod 3 as an error (the #103 shape)', () => {
    pkgAt('packages/core/node_modules/zod', 'zod', '3.25.76');
    const r = checkDepResolution(root);
    expect(r.findings).toHaveLength(1);
    const f = r.findings[0]!;
    expect(f.severity).toBe('error');
    expect(f.path).toBe('packages/core/node_modules/zod');
    expect(f.lockKey).toBe('@ws/core/zod');
    expect(f.reason).toBe('zod-too-old'); // not in lock AND workspace resolves it with no toJSONSchema
    expect(f.installedVersion).toBe('3.25.76');
    expect(formatReport(r)).toContain('bun run deps:clean-install');
  });

  it('flags a stale nested zod that is >= 4 but not in bun.lock as an error', () => {
    pkgAt('packages/core/node_modules/zod', 'zod', '4.3.6');
    const f = checkDepResolution(root).findings[0]!;
    expect(f.severity).toBe('error');
    expect(f.reason).toBe('not-in-lockfile');
  });

  it('only warns for stale nested zod copies under third-party packages (healthy existing checkout)', () => {
    // The WS03 shape: harmless leftovers that only the owning package loads.
    pkgAt('node_modules/@scope/lib/node_modules/zod', 'zod', '4.3.6'); // e.g. @modelcontextprotocol/sdk
    pkgAt('node_modules/left-pad/node_modules/eslint-plugin/node_modules/zod', 'zod', '3.25.76'); // e.g. eslint-plugin-react-hooks
    const r = checkDepResolution(root);
    expect(r.findings.filter(f => f.path.endsWith('/zod'))).toHaveLength(2);
    expect(r.findings.every(f => f.severity === 'warning' && f.reason === 'not-in-lockfile')).toBe(true);
    const report = formatReport(r);
    expect(report).not.toContain('ERROR');
    expect(report).toContain('bun run deps:clean-install');
  });

  it('warns (not errors) for a hoisted zod that is >= 4 but not the locked version', () => {
    pkgAt('node_modules/zod', 'zod', '4.3.6');
    const f = checkDepResolution(root).findings.find(x => x.path === 'node_modules/zod')!;
    expect(f.severity).toBe('warning');
    expect(f.reason).toBe('version-mismatch');
  });

  it('errors on a workspace-local zod even when mixed with harmless third-party leftovers', () => {
    pkgAt('node_modules/@scope/lib/node_modules/zod', 'zod', '4.3.6');
    pkgAt('packages/core/node_modules/zod', 'zod', '4.3.6');
    const r = checkDepResolution(root);
    expect(r.findings.filter(f => f.severity === 'error').map(f => f.path)).toEqual(['packages/core/node_modules/zod']);
    expect(r.findings.filter(f => f.severity === 'warning').map(f => f.path)).toEqual(['node_modules/@scope/lib/node_modules/zod']);
  });

  it('flags a hoisted zod at the wrong version', () => {
    pkgAt('node_modules/zod', 'zod', '3.25.76');
    const f = checkDepResolution(root).findings.find(x => x.path === 'node_modules/zod')!;
    expect(f.severity).toBe('error');
    expect(f.expectedVersion).toBe('4.6.7');
  });

  it('flags non-critical stale packages as warnings only', () => {
    pkgAt('node_modules/left-pad/node_modules/stale-dep', 'stale-dep', '1.0.0');
    pkgAt('node_modules/@scope/lib', '@scope/lib', '1.0.0'); // version mismatch
    const r = checkDepResolution(root);
    expect(r.findings.map(f => [f.severity, f.reason, f.path]).sort()).toEqual([
      ['warning', 'not-in-lockfile', 'node_modules/left-pad/node_modules/stale-dep'],
      ['warning', 'version-mismatch', 'node_modules/@scope/lib'],
    ].sort());
  });

  it('ignores dot dirs and symlinks (workspace links)', () => {
    mkdirSync(join(root, 'node_modules/.bin'), { recursive: true });
    mkdirSync(join(root, 'packages/core/node_modules'), { recursive: true });
    symlinkSync(join(root, 'packages/core'), join(root, 'node_modules/linked-ws'), 'dir');
    expect(checkDepResolution(root).findings).toEqual([]);
  });

  it('tolerates equivalent versions written differently (1.0.01 == 1.0.1)', () => {
    expect(sameVersion('1.0.1', '1.0.01')).toBe(true);
    expect(sameVersion('1.0.1', '1.0.2')).toBe(false);
  });

  it('throws a clear error when the root is not a bun workspace', () => {
    expect(() => checkDepResolution(join(root, 'nope'))).toThrow(/bun workspace root/);
  });
});

describe('lock parsing helpers', () => {
  it('parses JSONC with trailing commas', () => {
    expect(parseBunLock('{"packages": {"a": ["a@1.0.0",],},}').packages.a![0]).toBe('a@1.0.0');
  });
  it('extracts versions, ignoring workspace/git specs', () => {
    expect(lockedVersion(['zod@4.6.7'])).toBe('4.6.7');
    expect(lockedVersion(['@scope/lib@2.0.0'])).toBe('2.0.0');
    expect(lockedVersion(['@ws/core@workspace:packages/core'])).toBeUndefined();
    expect(lockedVersion(['x@github:owner/repo#abc123'])).toBeUndefined();
    expect(lockedVersion(['x@npm:other@1.0.0'])).toBe('1.0.0'); // alias: installed copy carries the real version
  });
});

describe('clean-install', () => {
  it('lists only existing node_modules dirs for the root and each workspace', () => {
    mkdirSync(join(root, 'packages/core/node_modules'), { recursive: true });
    const dirs = nodeModulesDirs(root).map(d => d.slice(root.length + 1)).sort();
    expect(dirs).toEqual(['node_modules', 'packages/core/node_modules']);
  });
});
