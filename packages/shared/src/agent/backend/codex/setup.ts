import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import { resolveCodexRuntime } from './runtime-resolver.ts';
import {
  NATIVE_CODEX_SESSION_DISABLED_FEATURES, NATIVE_CODEX_SESSION_ENABLED_FEATURES, setNativeCodexHost, type NativeCodexHost,
} from './session-runtime.ts';

/**
 * Native Codex is configured like Craft's other bundled runtimes: the `@openai/codex` dependency
 * provides the binary, and Craft keeps a dedicated Codex profile (sign-in, threads) in its config
 * directory. No feature flags or host-specific settings are required.
 *
 *   CRAFT_CODEX_HOME    — use a different profile directory
 *   CRAFT_CODEX_BINARY  — use a different codex executable
 *   CRAFT_CODEX_DISABLE — set to 1 to turn Native Codex off
 */
/**
 * Codex profile rules (`decision = "prompt"`): matching commands become approval requests, which
 * Craft answers by session mode.
 *
 * - `rm`: Codex's built-in exec policy forbids `rm -f`-style commands outright (no approval
 *   request, even with full access), so Execute (yolo) silently refused them. As a prompt rule they
 *   reach Craft, and Execute approves them.
 * - `git clean`, `xargs rm`, `shred`, `unlink`, `rmdir`: deletions, marked the same way. Harmless in
 *   Execute (approved at once) and explicit for anyone reading the profile.
 *
 * These rules are NOT what guards Ask/Guarded/Explore. Those modes run Codex with the `untrusted`
 * approval policy (see codexPolicy), so every command and every patch is escalated to Craft's
 * permission pipeline anyway. Prefix rules could not express
 * `find … -delete` or `python -c "shutil.rmtree(…)"` in any case.
 *
 * (An `allow` rule would be unsafe: Codex runs allowed commands outside the sandbox in every mode.)
 */
export const CRAFT_CODEX_RULES = `# Managed by Craft Agents: rewritten at every start.
# Deletions become approval requests; Craft answers by session mode (Execute approves them).
# Ask/Guarded/Explore escalate every non-read-only command to Craft regardless of these rules.
prefix_rule(pattern = ["rm"], decision = "prompt", justification = "Deletes files")
prefix_rule(pattern = ["git", "clean"], decision = "prompt", justification = "Deletes untracked files")
prefix_rule(pattern = ["xargs", "rm"], decision = "prompt", justification = "Deletes files")
prefix_rule(pattern = ["shred"], decision = "prompt", justification = "Destroys files")
prefix_rule(pattern = ["unlink"], decision = "prompt", justification = "Deletes files")
prefix_rule(pattern = ["rmdir"], decision = "prompt", justification = "Deletes directories")
`;

type Warn = (message: string) => void;
const defaultWarn: Warn = m => console.warn(m);

/** (Re)write craft.rules when missing or changed. Call after quarantineForeignRules (no symlinks left). */
function installCraftRules(profileDir: string): void {
  const dir = join(profileDir, 'rules');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, 'craft.rules');
  if (!existsSync(file) || readFileSync(file, 'utf8') !== CRAFT_CODEX_RULES) {
    writeFileSync(file, CRAFT_CODEX_RULES, { mode: 0o600 });
  }
}

function moveToQuarantine(profileDir: string, path: string, warn: Warn): string | undefined {
  const quarantine = join(profileDir, 'rules.quarantine');
  mkdirSync(quarantine, { recursive: true, mode: 0o700 });
  const target = join(quarantine, `${basename(path)}.${Date.now()}`);
  try {
    renameSync(path, target); // moves a symlink itself, never its target
    warn(`[native-codex] Quarantined Codex rules entry ${path} → ${target}`);
    return target;
  } catch (error) {
    warn(`[native-codex] Could not quarantine ${path}: ${error instanceof Error ? error.message : error}`);
    return undefined;
  }
}

/**
 * Move every profile rules entry Craft did not write to `<profile>/rules.quarantine/<name>.<ms>`:
 * any `*.rules` other than craft.rules, and any symlink or non-regular file (craft.rules included).
 * A rules dir that is itself a symlink or not a directory is moved whole.
 * An `allow` rule skips both the approval and the sandbox, so Craft would never see the command.
 * Craft never answers with `acceptWithExecpolicyAmendment`, so no other rules file came from Craft.
 * Returns the quarantined paths.
 */
export function quarantineForeignRules(profileDir: string, warn: Warn = defaultWarn): string[] {
  const dir = join(profileDir, 'rules');
  let dirStat;
  try { dirStat = lstatSync(dir); } catch { return []; }
  if (!dirStat.isDirectory()) {
    const moved = moveToQuarantine(profileDir, dir, warn);
    return moved ? [moved] : [];
  }
  const moved: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    let entry;
    try { entry = lstatSync(path); } catch { continue; }
    const foreignRules = name.endsWith('.rules') && name !== 'craft.rules';
    if (!foreignRules && entry.isFile()) continue;
    if (!foreignRules && !name.endsWith('.rules') && !entry.isSymbolicLink()) continue;
    const target = moveToQuarantine(profileDir, path, warn);
    if (target) moved.push(target);
  }
  return moved;
}

/**
 * Make the profile's rules exactly Craft's: quarantine anything else, then (re)write craft.rules.
 * Runs at setup and before every session app-server start.
 */
export function enforceCraftRules(profileDir: string, warn: Warn = defaultWarn): string[] {
  const moved = quarantineForeignRules(profileDir, warn);
  installCraftRules(profileDir);
  return moved;
}

export function nativeCodexProfileDir(configDir: string, env: NodeJS.ProcessEnv = process.env): string {
  const override = env.CRAFT_CODEX_HOME;
  return override && isAbsolute(override) ? override : join(configDir, 'codex');
}

export interface NativeCodexSetupResult {
  host?: NativeCodexHost;
  version?: string;
  migratedFrom?: string;
  reason?: string;
}

export function configureNativeCodex(configDir: string, env: NodeJS.ProcessEnv = process.env): NativeCodexSetupResult {
  if (env.CRAFT_CODEX_DISABLE === '1') {
    setNativeCodexHost(undefined);
    return { reason: 'disabled by CRAFT_CODEX_DISABLE' };
  }
  const runtime = resolveCodexRuntime(env);
  if (!runtime) {
    setNativeCodexHost(undefined);
    return { reason: 'the @openai/codex runtime is not installed for this platform' };
  }
  const profileDir = nativeCodexProfileDir(configDir, env);
  let migratedFrom: string | undefined;
  // One-time move of the profile used by the earlier opt-in setup (keeps sign-in and threads).
  const legacy = env.CRAFT_CODEX_PILOT_PROFILE;
  if (!existsSync(profileDir) && legacy && isAbsolute(legacy) && legacy !== profileDir && existsSync(legacy)) {
    renameSync(legacy, profileDir);
    migratedFrom = legacy;
  }
  mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  chmodSync(profileDir, 0o700);
  enforceCraftRules(profileDir);
  const host: NativeCodexHost = {
    executable: runtime.executable,
    profileDir,
    pathDirs: runtime.pathDirs,
    disabledFeatures: NATIVE_CODEX_SESSION_DISABLED_FEATURES,
    enabledFeatures: NATIVE_CODEX_SESSION_ENABLED_FEATURES,
  };
  setNativeCodexHost(host);
  return { host, version: runtime.version, ...(migratedFrom && { migratedFrom }) };
}
