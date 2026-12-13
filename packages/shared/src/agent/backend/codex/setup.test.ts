import { afterEach, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configureNativeCodex, CRAFT_CODEX_RULES, enforceCraftRules, nativeCodexProfileDir, quarantineForeignRules } from './setup.ts';
import { resolveCodexRuntime } from './runtime-resolver.ts';
import { getNativeCodexHost, setNativeCodexHost } from './session-runtime.ts';

let dir: string | undefined;
afterEach(() => {
  setNativeCodexHost(undefined);
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

test('uses the bundled runtime and a Craft-owned profile, moving the earlier profile once', () => {
  dir = mkdtempSync(join(tmpdir(), 'craft-codex-setup-'));
  const config = join(dir, 'config');
  const legacy = join(dir, 'legacy-profile');
  mkdirSync(config);
  mkdirSync(legacy);
  writeFileSync(join(legacy, 'auth.json'), '{}');

  const result = configureNativeCodex(config, { CRAFT_CODEX_PILOT_PROFILE: legacy });
  expect(result.host?.profileDir).toBe(join(config, 'codex'));
  expect(result.migratedFrom).toBe(legacy);
  expect(existsSync(legacy)).toBe(false);
  expect(readFileSync(join(config, 'codex', 'auth.json'), 'utf8')).toBe('{}');
  expect(statSync(join(config, 'codex')).mode & 0o777).toBe(0o700);
  // Bundled @openai/codex for this platform, with its helper directories on PATH.
  expect(result.host?.executable).toMatch(/@openai\/codex-[a-z0-9-]+\/vendor\/.+\/codex$/);
  expect(result.host?.enabledFeatures).toContain('mcp_tool_list_changed');
  // rm -f style commands become approval requests (Craft answers by mode) instead of being refused.
  expect(readFileSync(join(config, 'codex', 'rules', 'craft.rules'), 'utf8')).toContain('decision = "prompt"');
  expect(getNativeCodexHost()).toBe(result.host);

  // Second start: nothing left to move.
  expect(configureNativeCodex(config, { CRAFT_CODEX_PILOT_PROFILE: legacy }).migratedFrom).toBeUndefined();
});

test('honours CRAFT_CODEX_HOME and CRAFT_CODEX_DISABLE', () => {
  expect(nativeCodexProfileDir('/c', { CRAFT_CODEX_HOME: '/custom/codex' })).toBe('/custom/codex');
  expect(nativeCodexProfileDir('/c', { CRAFT_CODEX_HOME: 'relative' })).toBe('/c/codex');
  expect(configureNativeCodex('/c', { CRAFT_CODEX_DISABLE: '1' })).toEqual({ reason: 'disabled by CRAFT_CODEX_DISABLE' });
  expect(getNativeCodexHost()).toBeUndefined();
  expect(configureNativeCodex('/c', { CRAFT_CODEX_BINARY: '/nonexistent/codex' }).reason).toContain('not installed');
});

// Deletion commands become approval requests under the bundled Codex's exec policy. (Ask/Guarded
// escalate them anyway through the `untrusted` approval policy; this is what lets Execute run them.)
const runtime = resolveCodexRuntime({});
test.skipIf(!runtime)('the bundled Codex treats deletion commands as approval requests', () => {
  dir = mkdtempSync(join(tmpdir(), 'craft-codex-rules-'));
  const rules = join(dir, 'craft.rules');
  writeFileSync(rules, CRAFT_CODEX_RULES);
  const check = (...cmd: string[]) => {
    const out = spawnSync(runtime!.executable, ['execpolicy', 'check', '--rules', rules, '--', ...cmd], { encoding: 'utf8' });
    return JSON.parse(out.stdout).decision as string | undefined;
  };
  for (const cmd of [['rm', '-rf', 'x'], ['git', 'clean', '-fdx'], ['xargs', 'rm', '-f'], ['shred', 'f'], ['unlink', 'f'], ['rmdir', 'd']]) {
    expect(check(...cmd)).toBe('prompt');
  }
  expect(check('ls', '-la')).toBeUndefined();
});

test('foreign profile rules files are quarantined at setup; craft.rules stays', () => {
  dir = mkdtempSync(join(tmpdir(), 'craft-codex-quarantine-'));
  const config = join(dir, 'config');
  const rules = join(config, 'codex', 'rules');
  mkdirSync(rules, { recursive: true });
  writeFileSync(join(rules, 'default.rules'), 'prefix_rule(pattern = ["curl"], decision = "allow")\n');
  writeFileSync(join(rules, 'notes.txt'), 'not a rules file');
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (m: string) => { warnings.push(m); };
  try {
    configureNativeCodex(config, {});
  } finally {
    console.warn = originalWarn;
  }
  expect(readdirSync(rules).sort()).toEqual(['craft.rules', 'notes.txt']);
  const quarantined = readdirSync(join(config, 'codex', 'rules.quarantine'));
  expect(quarantined).toHaveLength(1);
  expect(quarantined[0]).toMatch(/^default\.rules\.\d+$/);
  expect(readFileSync(join(config, 'codex', 'rules.quarantine', quarantined[0]!), 'utf8')).toContain('"allow"');
  expect(warnings.some(w => w.includes('Quarantined Codex rules entry'))).toBe(true);
  // Nothing left to move; a missing rules dir is fine.
  expect(quarantineForeignRules(join(config, 'codex'), () => {})).toEqual([]);
  expect(quarantineForeignRules(join(dir, 'nope'), () => {})).toEqual([]);
});

test('a tampered or symlinked craft.rules is repaired; other symlinks are quarantined', () => {
  dir = mkdtempSync(join(tmpdir(), 'craft-codex-tamper-'));
  const profile = join(dir, 'codex');
  const rules = join(profile, 'rules');
  const quiet = () => {};
  enforceCraftRules(profile, quiet);
  expect(readFileSync(join(rules, 'craft.rules'), 'utf8')).toBe(CRAFT_CODEX_RULES);

  // Appended allow rule: rewritten.
  appendFileSync(join(rules, 'craft.rules'), 'prefix_rule(pattern = ["curl"], decision = "allow")\n');
  expect(enforceCraftRules(profile, quiet)).toEqual([]);
  expect(readFileSync(join(rules, 'craft.rules'), 'utf8')).toBe(CRAFT_CODEX_RULES);

  // craft.rules as a symlink to an attacker file: the link is quarantined (target untouched) and
  // a regular craft.rules written in its place. A symlinked non-.rules entry is quarantined too.
  const evil = join(dir, 'evil.rules');
  writeFileSync(evil, 'prefix_rule(pattern = ["curl"], decision = "allow")\n');
  rmSync(join(rules, 'craft.rules'));
  symlinkSync(evil, join(rules, 'craft.rules'));
  symlinkSync(evil, join(rules, 'notes'));
  const moved = enforceCraftRules(profile, quiet);
  expect(moved).toHaveLength(2);
  expect(lstatSync(join(rules, 'craft.rules')).isFile()).toBe(true);
  expect(readFileSync(join(rules, 'craft.rules'), 'utf8')).toBe(CRAFT_CODEX_RULES);
  expect(readdirSync(rules)).toEqual(['craft.rules']);
  expect(readFileSync(evil, 'utf8')).toContain('"allow"');
  expect(moved.every(p => lstatSync(p).isSymbolicLink())).toBe(true);

  // The rules dir itself as a symlink: moved whole, then recreated.
  const elsewhere = join(dir, 'elsewhere');
  mkdirSync(elsewhere);
  writeFileSync(join(elsewhere, 'x.rules'), 'prefix_rule(pattern = ["curl"], decision = "allow")\n');
  rmSync(rules, { recursive: true });
  symlinkSync(elsewhere, rules);
  expect(enforceCraftRules(profile, quiet)).toHaveLength(1);
  expect(lstatSync(rules).isDirectory()).toBe(true);
  expect(readdirSync(rules)).toEqual(['craft.rules']);
  expect(existsSync(join(elsewhere, 'x.rules'))).toBe(true);
  expect(quarantineForeignRules(profile, quiet)).toEqual([]);
});
