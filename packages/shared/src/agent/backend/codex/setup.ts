import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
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
 * Codex's built-in exec policy forbids `rm -f`-style commands outright: no approval request, even
 * with full access and no approvals, so Craft's Execute (yolo) mode silently refused them. This
 * profile rule turns them into an approval request instead, which Craft answers by session mode:
 * Execute approves it, Ask/Guarded prompt the user, Explore's rules apply. (An `allow` rule would
 * be unsafe: Codex runs allowed commands outside the sandbox in every mode.)
 */
export const CRAFT_CODEX_RULES = `# Managed by Craft Agents: rewritten at every start.
# Codex forbids rm -f style commands by default. Ask instead; Craft answers by session mode.
prefix_rule(pattern = ["rm"], decision = "prompt", justification = "Deletes files")
`;

function installCraftRules(profileDir: string): void {
  const dir = join(profileDir, 'rules');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, 'craft.rules');
  if (!existsSync(file) || readFileSync(file, 'utf8') !== CRAFT_CODEX_RULES) {
    writeFileSync(file, CRAFT_CODEX_RULES, { mode: 0o600 });
  }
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
  installCraftRules(profileDir);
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
