import { beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import {
  ZodJsonSchemaUnsupportedError,
  assertZodJsonSchemaSupport,
  describeResolvedZod,
  resetZodSupportCheckForTests,
} from './zod-support.ts';
import { assertSessionToolsZodSupport, getToolDefsAsJsonSchema, toolInputJsonSchema } from './tool-defs.ts';

beforeEach(() => resetZodSupportCheckForTests());

// What `import { z } from 'zod'` yields from a stale Zod 3 copy: no toJSONSchema export.
const fakeZod3 = { object: () => ({}), string: () => ({}) } as { toJSONSchema?: unknown };

describe('assertZodJsonSchemaSupport (issue #103)', () => {
  it('throws an actionable error naming the resolved zod and the fix when toJSONSchema is missing', () => {
    let err: unknown;
    try {
      assertZodJsonSchemaSupport(fakeZod3, () => ({ path: '/repo/packages/session-tools-core/node_modules/zod', version: '3.25.76' }));
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ZodJsonSchemaUnsupportedError);
    const msg = (err as Error).message;
    expect(msg).toContain('zod@3.25.76');
    expect(msg).toContain('/repo/packages/session-tools-core/node_modules/zod');
    expect(msg).toContain('bun run deps:clean-install');
    expect(msg).not.toContain('is not a function');
  });

  it('still throws a useful message when the resolved path cannot be determined', () => {
    expect(() => assertZodJsonSchemaSupport(fakeZod3, () => ({}))).toThrow(/needs Zod 4.*deps:clean-install/s);
  });

  it('does not throw for a module with toJSONSchema and caches the success', () => {
    expect(() => assertZodJsonSchemaSupport({ toJSONSchema: () => ({}) })).not.toThrow();
    // Cached: a later broken module is not re-examined (only the real, fixed module is ever passed in prod).
    expect(() => assertZodJsonSchemaSupport(fakeZod3)).not.toThrow();
  });
});

describe('describeResolvedZod', () => {
  it('finds the zod package dir and version for the real resolution', () => {
    const info = describeResolvedZod();
    expect(info.path).toMatch(/zod$/);
    expect(Number(info.version?.split('.')[0])).toBeGreaterThanOrEqual(4);
  });

  it('walks up from the resolved entry file to the zod package.json', () => {
    const dir = mkdtempSync(join(tmpdir(), 'zod-resolve-'));
    try {
      mkdirSync(join(dir, 'node_modules/zod/lib'), { recursive: true });
      writeFileSync(join(dir, 'node_modules/zod/package.json'), JSON.stringify({ name: 'zod', version: '3.25.76' }));
      const entry = pathToFileURL(join(dir, 'node_modules/zod/lib/index.cjs')).href;
      expect(describeResolvedZod(() => entry)).toEqual({ path: join(dir, 'node_modules/zod'), version: '3.25.76' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never throws when resolution fails', () => {
    expect(describeResolvedZod(() => { throw new Error('boom'); })).toEqual({});
  });
});

describe('wiring in tool-defs', () => {
  it('real zod passes the startup assertion and converts every tool', () => {
    expect(typeof z.toJSONSchema).toBe('function');
    expect(() => assertSessionToolsZodSupport()).not.toThrow();
    expect(getToolDefsAsJsonSchema().length).toBeGreaterThan(0);
    expect(toolInputJsonSchema(z.object({ a: z.string() })).additionalProperties).toBe(false);
  });
});
