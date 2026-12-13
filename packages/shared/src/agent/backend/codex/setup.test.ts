import { afterEach, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configureNativeCodex, CRAFT_CODEX_RULES, nativeCodexProfileDir } from './setup.ts';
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
