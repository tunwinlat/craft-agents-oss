#!/usr/bin/env bun
/**
 * Detect stale installed packages that bun.lock no longer describes (issue #103).
 *
 * `bun install` on an EXISTING checkout does not remove nested `node_modules` directories left
 * over from an older dependency tree. A stale `packages/session-tools-core/node_modules/zod`
 * (Zod 3) shadowed the Zod 4 from bun.lock and broke every Codex/Pi session at start.
 *
 * What it checks (read-only; it never deletes anything):
 *  - every installed package dir under `node_modules/` (recursively through nested `node_modules`)
 *    and under each workspace's own `node_modules/` maps to a bun.lock `packages` key
 *    (`a`, `a/b` for nested, `<workspace-name>/b` for workspace-local) with a matching version;
 *  - every workspace that depends on `zod` resolves a Zod >= 4 (needs `z.toJSONSchema`).
 *
 * Severity (errors are limited to what is known to break the app, so a healthy existing checkout
 * with harmless third-party leftovers is never blocked):
 *  - error:   a workspace that depends on zod resolves Zod < 4, or a workspace-local
 *             `packages/*` / `apps/*` `node_modules/<critical package>` is not in bun.lock or has a
 *             different version (the #103 shape). Exits 1.
 *  - warning: every other stale/mismatched copy, including nested copies under third-party packages
 *             (e.g. `node_modules/@modelcontextprotocol/sdk/node_modules/zod`, which only that
 *             package loads). Reported, exit 0.
 *
 * Usage:
 *   bun scripts/check-dep-resolution.ts              # report; exit 1 only on errors
 *   bun scripts/check-dep-resolution.ts --postinstall # same, with a short header; honours SKIP_DEP_RESOLUTION_CHECK=1
 *   bun scripts/check-dep-resolution.ts --json       # machine-readable output
 *   bun scripts/check-dep-resolution.ts --root <dir> # check another checkout / a test fixture
 *
 * Fix: `bun run deps:clean-install`.
 */
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/**
 * Packages where a stale copy shadowing the locked one inside OUR workspaces breaks runtime
 * behaviour. Only workspace-local copies (`packages/<x>/node_modules/<pkg>`) are errors; nested
 * copies inside third-party packages are warnings because only that package loads them.
 */
export const CRITICAL_PACKAGES: ReadonlySet<string> = new Set(['zod']);

export type Severity = 'error' | 'warning';

export interface Finding {
  severity: Severity;
  /** Path of the offending installed package, relative to the checked root. */
  path: string;
  /** bun.lock `packages` key this directory should correspond to. */
  lockKey: string;
  installedVersion?: string;
  /** Version bun.lock expects for that key (absent when the key is not in bun.lock at all). */
  expectedVersion?: string;
  reason: 'not-in-lockfile' | 'version-mismatch' | 'zod-too-old';
  message: string;
}

export interface CheckResult {
  findings: Finding[];
  scannedPackages: number;
}

interface WorkspaceInfo {
  dir: string; // absolute
  name: string;
  deps: Record<string, string>;
}

// ---- helpers ---------------------------------------------------------------------------------

function readJson(path: string): any | undefined {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}

/** bun.lock is JSONC (trailing commas). Prefer Bun's parser, fall back to a comma strip. */
export function parseBunLock(text: string): { workspaces: Record<string, any>; packages: Record<string, any[]> } {
  const jsonc = (globalThis as any).Bun?.JSONC;
  if (jsonc?.parse) return jsonc.parse(text);
  return JSON.parse(text.replace(/,(\s*[}\]])/g, '$1'));
}

/** Version part of a lock entry's first element (`zod@4.6.7` -> `4.6.7`); undefined for non-registry specs. */
export function lockedVersion(entry: unknown): string | undefined {
  const id = Array.isArray(entry) ? entry[0] : undefined;
  if (typeof id !== 'string') return undefined;
  const at = id.lastIndexOf('@');
  if (at <= 0) return undefined;
  const ver = id.slice(at + 1);
  return /^\d+\.\d+\.\d+/.test(ver) ? ver : undefined; // skips workspace:, github:, npm: aliases
}

/** Compare versions the way semver does for the numeric core (`1.0.01` equals `1.0.1`; some packages ship odd manifests). */
export function sameVersion(a: string, b: string): boolean {
  if (a === b) return true;
  const norm = (v: string) => v.replace(/^(\d+)\.(\d+)\.(\d+)/, (_, x, y, z) => `${Number(x)}.${Number(y)}.${Number(z)}`);
  return norm(a) === norm(b);
}

function workspaceGlobs(rootPkg: any): string[] {
  const w = rootPkg?.workspaces;
  const list: unknown = Array.isArray(w) ? w : w?.packages;
  return Array.isArray(list) ? (list as string[]) : [];
}

function listWorkspaces(root: string, rootPkg: any): WorkspaceInfo[] {
  const out: WorkspaceInfo[] = [];
  for (const glob of workspaceGlobs(rootPkg)) {
    // Only the `dir/*` and literal `dir` forms this repo uses are supported.
    const base = glob.endsWith('/*') ? glob.slice(0, -2) : glob;
    const baseAbs = join(root, base);
    const candidates = glob.endsWith('/*') && existsSync(baseAbs)
      ? readdirSync(baseAbs, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => join(baseAbs, d.name))
      : [baseAbs];
    for (const dir of candidates) {
      const pkg = readJson(join(dir, 'package.json'));
      if (pkg?.name) out.push({ dir, name: pkg.name, deps: { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.optionalDependencies } });
    }
  }
  return out;
}

/** Real (non-symlink) package directories directly inside a node_modules dir, with their names. */
function listInstalled(nodeModulesDir: string): Array<{ name: string; dir: string }> {
  let entries;
  try {
    entries = readdirSync(nodeModulesDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: Array<{ name: string; dir: string }> = [];
  for (const e of entries) {
    if (e.name.startsWith('.')) continue; // .bin, .cache, .bun ...
    const dir = join(nodeModulesDir, e.name);
    if (e.name.startsWith('@')) {
      let scoped;
      try {
        scoped = readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const s of scoped) {
        if (s.name.startsWith('.')) continue;
        const sdir = join(dir, s.name);
        if (isRealDir(sdir)) out.push({ name: `${e.name}/${s.name}`, dir: sdir });
      }
    } else if (isRealDir(dir)) {
      out.push({ name: e.name, dir });
    }
  }
  return out;
}

function isRealDir(p: string): boolean {
  try {
    const st = lstatSync(p);
    return st.isDirectory() && !st.isSymbolicLink(); // symlinks are workspace links / linked installs
  } catch {
    return false;
  }
}

/** Nearest installed version of `name` as Node would resolve it from `fromDir`. */
function resolveInstalled(name: string, fromDir: string, root: string): { dir: string; version?: string } | undefined {
  let dir = fromDir;
  for (;;) {
    const candidate = join(dir, 'node_modules', name);
    if (existsSync(join(candidate, 'package.json'))) {
      return { dir: candidate, version: readJson(join(candidate, 'package.json'))?.version };
    }
    if (dir === root) return undefined;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

// ---- main check ------------------------------------------------------------------------------

export function checkDepResolution(rootInput: string): CheckResult {
  const root = resolve(rootInput);
  const rel = (p: string) => p.slice(root.length + 1).split('\\').join('/') || '.';
  const rootPkg = readJson(join(root, 'package.json'));
  const lockPath = join(root, 'bun.lock');
  if (!rootPkg || !existsSync(lockPath)) {
    throw new Error(`${root} does not look like a bun workspace root (need package.json and bun.lock)`);
  }
  const lock = parseBunLock(readFileSync(lockPath, 'utf8'));
  const lockPackages = lock.packages ?? {};
  const workspaces = listWorkspaces(root, rootPkg);

  const findings: Finding[] = [];
  let scanned = 0;

  const inspect = (name: string, dir: string, lockKey: string, workspaceLocal = false) => {
    scanned++;
    const pkg = readJson(join(dir, 'package.json'));
    const installed: string | undefined = pkg?.version;
    const entry = lockPackages[lockKey];
    const severity: Severity = workspaceLocal && CRITICAL_PACKAGES.has(name) ? 'error' : 'warning';
    if (!entry) {
      findings.push({
        severity, path: rel(dir), lockKey, installedVersion: installed, reason: 'not-in-lockfile',
        message: `${rel(dir)}${installed ? ` (${installed})` : ''} is not in bun.lock (stale leftover from an older install)`,
      });
    } else {
      const expected = lockedVersion(entry);
      if (expected && installed && !sameVersion(expected, installed)) {
        findings.push({
          severity, path: rel(dir), lockKey, installedVersion: installed, expectedVersion: expected, reason: 'version-mismatch',
          message: `${rel(dir)} is ${installed} but bun.lock resolves ${expected}`,
        });
      }
    }
    // Recurse into nested node_modules: key is `<lockKey>/<child>`.
    for (const child of listInstalled(join(dir, 'node_modules'))) {
      inspect(child.name, child.dir, `${lockKey}/${child.name}`);
    }
  };

  for (const pkg of listInstalled(join(root, 'node_modules'))) inspect(pkg.name, pkg.dir, pkg.name);
  for (const ws of workspaces) {
    for (const pkg of listInstalled(join(ws.dir, 'node_modules'))) inspect(pkg.name, pkg.dir, `${ws.name}/${pkg.name}`, true);
  }

  // Hard guarantee for the #103 failure: every workspace that uses zod must resolve Zod >= 4.
  const seen = new Set(findings.map(f => f.path));
  for (const ws of [{ dir: root, name: rootPkg.name as string, deps: { ...rootPkg.dependencies, ...rootPkg.devDependencies } }, ...workspaces]) {
    if (!ws.deps.zod) continue;
    const hit = resolveInstalled('zod', ws.dir, root);
    const major = hit?.version ? Number(hit.version.split('.')[0]) : NaN;
    if (hit && major < 4) {
      const p = rel(hit.dir);
      if (seen.has(p)) {
        // Upgrade the existing finding's message instead of duplicating it.
        const f = findings.find(x => x.path === p)!;
        f.severity = 'error';
        f.reason = 'zod-too-old';
        f.message += `; ${ws.name} resolves it, but Zod ${hit.version} has no z.toJSONSchema (Zod >= 4 required)`;
      } else {
        findings.push({
          severity: 'error', path: p, lockKey: `${ws.name}/zod`, installedVersion: hit.version, reason: 'zod-too-old',
          message: `${ws.name} resolves zod ${hit.version} at ${p}, which has no z.toJSONSchema (Zod >= 4 required)`,
        });
      }
    }
  }

  findings.sort((a, b) => (a.severity === b.severity ? a.path.localeCompare(b.path) : a.severity === 'error' ? -1 : 1));
  return { findings, scannedPackages: scanned };
}

// ---- CLI -------------------------------------------------------------------------------------

export const CLEAN_INSTALL_HINT = 'Fix: bun run deps:clean-install   (removes node_modules/, packages/*/node_modules, apps/*/node_modules, then bun install --frozen-lockfile)';

export function formatReport(result: CheckResult): string {
  const errors = result.findings.filter(f => f.severity === 'error');
  const warnings = result.findings.filter(f => f.severity === 'warning');
  const lines: string[] = [];
  if (errors.length) {
    lines.push(`ERROR: ${errors.length} stale install(s) that shadow a locked dependency in a workspace package and break the app at runtime:`);
    for (const f of errors) lines.push(`  - ${f.message}`);
  }
  if (warnings.length) {
    lines.push(`warning: ${warnings.length} installed package(s) differ from bun.lock (harmless today, but drift):`);
    for (const f of warnings) lines.push(`  - ${f.message}`);
  }
  if (result.findings.length) lines.push(CLEAN_INSTALL_HINT);
  return lines.join('\n');
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const rootIdx = args.indexOf('--root');
  const root = rootIdx >= 0 && args[rootIdx + 1] ? args[rootIdx + 1]! : resolve(import.meta.dir, '..');
  const postinstall = args.includes('--postinstall');
  if (postinstall && process.env.SKIP_DEP_RESOLUTION_CHECK === '1') process.exit(0);
  let result: CheckResult;
  try {
    result = checkDepResolution(root);
  } catch (err) {
    // Never fail an install because the checker itself could not run.
    console.error(`[deps:check] skipped: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(postinstall ? 0 : 1);
  }
  if (args.includes('--json')) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.findings.length) {
    console.error(`[deps:check] ${formatReport(result)}`);
  } else if (!postinstall) {
    console.log(`[deps:check] OK: ${result.scannedPackages} installed packages match bun.lock`);
  }
  process.exit(result.findings.some(f => f.severity === 'error') ? 1 : 0);
}
