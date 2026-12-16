#!/usr/bin/env bun
/**
 * `bun run deps:clean-install` — remove every installed node_modules tree in the workspace and
 * reinstall exactly what bun.lock says (issue #103: stale nested node_modules after a major bump).
 *
 * Only node_modules directories are removed (root, plus each workspace's own), nothing else.
 * `--dry-run` lists what would be removed. `--no-install` skips the reinstall.
 */
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

export function nodeModulesDirs(root: string): string[] {
  const rootPkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const globs: string[] = Array.isArray(rootPkg.workspaces) ? rootPkg.workspaces : rootPkg.workspaces?.packages ?? [];
  const dirs = [join(root, 'node_modules')];
  for (const glob of globs) {
    const base = glob.endsWith('/*') ? glob.slice(0, -2) : glob;
    const baseAbs = join(root, base);
    const wsDirs = glob.endsWith('/*') && existsSync(baseAbs)
      ? readdirSync(baseAbs, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => join(baseAbs, d.name))
      : [baseAbs];
    for (const d of wsDirs) dirs.push(join(d, 'node_modules'));
  }
  return dirs.filter(d => existsSync(d));
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, '..');
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const dirs = nodeModulesDirs(root);
  for (const d of dirs) {
    console.log(`${dryRun ? 'would remove' : 'removing'} ${d.slice(root.length + 1)}`);
    if (!dryRun) rmSync(d, { recursive: true, force: true });
  }
  if (dryRun || args.includes('--no-install')) process.exit(0);
  const proc = Bun.spawnSync(['bun', 'install', '--frozen-lockfile'], { cwd: root, stdio: ['inherit', 'inherit', 'inherit'] });
  process.exit(proc.exitCode ?? 1);
}
