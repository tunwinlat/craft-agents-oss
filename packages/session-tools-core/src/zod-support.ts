/**
 * Runtime guard for the Zod build session-tools-core resolved.
 *
 * `toolInputJsonSchema()` needs Zod 4's built-in `z.toJSONSchema`. On an existing checkout,
 * `bun install` can leave a stale nested `packages/session-tools-core/node_modules/zod` (Zod 3)
 * from an older dependency tree. Node/Bun resolve that copy first, `z.toJSONSchema` is
 * `undefined`, and Codex/Pi sessions die with the unhelpful "z.toJSONSchema is not a function".
 * This turns that into an actionable error (issue #103).
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const STALE_ZOD_FIX_HINT =
  'This is almost always a stale nested node_modules left over from an older dependency tree. ' +
  'Run `bun run deps:check` to see which copies are stale, then `bun run deps:clean-install` ' +
  '(or: rm -rf node_modules packages/*/node_modules apps/*/node_modules && bun install --frozen-lockfile). ' +
  'Restart the server afterwards so the old module is dropped from memory.';

export interface ResolvedZodInfo {
  /** Absolute path of the resolved zod package directory, when it could be determined. */
  path?: string;
  /** `version` from that package's package.json, when readable. */
  version?: string;
}

/**
 * Default resolver. `require.resolve` works in Bun ESM (resolves relative to this file, same as the
 * `import { z } from 'zod'` in tool-defs.ts) and in the esbuild CJS bundles. `import.meta.resolve`
 * does not: esbuild compiles `import.meta` to `{}` in CJS output, which warns and loses the path.
 * Throws when unavailable; describeResolvedZod() turns that into an empty result.
 */
const defaultResolve = (specifier: string): string => require.resolve(specifier);

/** Best-effort: where does `import 'zod'` resolve from this package? Never throws. */
export function describeResolvedZod(resolve: (specifier: string) => string = defaultResolve): ResolvedZodInfo {
  try {
    const url = resolve('zod');
    let dir = dirname(url.startsWith('file:') ? fileURLToPath(url) : url);
    // Walk up to the package root (the dir whose package.json is named "zod").
    for (let i = 0; i < 6; i++) {
      const pkgPath = join(dir, 'package.json');
      if (existsSync(pkgPath)) {
        const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { name?: string; version?: string };
        if (pkg.name === 'zod') return { path: dir, version: pkg.version };
      }
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return { path: dirname(url.startsWith('file:') ? fileURLToPath(url) : url) };
  } catch {
    return {};
  }
}

export class ZodJsonSchemaUnsupportedError extends Error {
  constructor(info: ResolvedZodInfo) {
    const where = info.path
      ? `resolved zod${info.version ? `@${info.version}` : ''} at ${info.path}`
      : 'the resolved zod copy';
    super(
      `session-tools-core needs Zod 4 (z.toJSONSchema), but ${where} does not provide it. ${STALE_ZOD_FIX_HINT}`,
    );
    this.name = 'ZodJsonSchemaUnsupportedError';
  }
}

let verified = false;

/**
 * Throw a {@link ZodJsonSchemaUnsupportedError} when `zodModule` lacks `toJSONSchema`.
 * A passing check on the real module is cached, so per-call cost is a boolean read.
 */
export function assertZodJsonSchemaSupport(
  zodModule: { toJSONSchema?: unknown },
  describe: () => ResolvedZodInfo = describeResolvedZod,
): void {
  if (verified) return;
  if (typeof zodModule?.toJSONSchema !== 'function') {
    throw new ZodJsonSchemaUnsupportedError(describe());
  }
  verified = true;
}

/** Test hook: forget a cached successful check. */
export function resetZodSupportCheckForTests(): void {
  verified = false;
}
