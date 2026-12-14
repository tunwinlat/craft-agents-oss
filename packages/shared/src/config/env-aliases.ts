/**
 * `MUSKEG_*` environment variable aliases.
 *
 * Muskeg Hub accepts every `CRAFT_<X>` setting under the new prefix as `MUSKEG_<X>`.
 * Instead of teaching ~150 call sites about two names, each process entry point
 * (server, Electron main and preload, CLI) runs `applyMuskegEnvAliases()` as its
 * first import, before any other module reads the environment. It folds each
 * `MUSKEG_<X>` into `CRAFT_<X>` and then deletes the `MUSKEG_<X>` key, so
 * downstream code, child process environments and the secret strippers
 * (`takeCraftServerSecretsFromEnv`, subprocess env sanitizers) only ever see the
 * `CRAFT_*` name.
 *
 * Precedence (security-reviewed):
 * - `CRAFT_<X>` wins. `MUSKEG_<X>` only fills in when `CRAFT_<X>` is unset or empty.
 *   Bun auto-loads `.env` from the working directory; a stray `.env` with
 *   `MUSKEG_RPC_HOST` or `MUSKEG_SERVER_TOKEN` must not override values a parent
 *   process forced through `CRAFT_*` (e.g. the CLI server spawner).
 * - An empty `MUSKEG_<X>` never overrides anything.
 * - Both set to different non-empty values: `CRAFT_<X>` is kept and the key name
 *   (never the value) is reported in `conflicts`.
 * - `MUSKEG_<X>` is always removed. Idempotent: a second call is a no-op.
 *
 * Keep this module import-free: it must be safe to evaluate first. The preloaded
 * network interceptor (`interceptor-common.ts`) carries an inline copy of the same
 * loop because it ships as standalone files; `env-aliases.test.ts` checks that both
 * behave the same.
 *
 * Not aliased: systemd `LoadCredential=` names (`$CREDENTIALS_DIRECTORY/CRAFT_SERVER_TOKEN`
 * etc.) are files, not env vars, and keep their `CRAFT_` names.
 */

export const MUSKEG_ENV_PREFIX = 'MUSKEG_';
export const CRAFT_ENV_PREFIX = 'CRAFT_';

/** Mutable environment map (process.env or a plain object in tests). */
export type MutableEnv = Record<string, string | undefined>;

export interface MuskegEnvAliasResult {
  /** `CRAFT_<X>` names whose value came from `MUSKEG_<X>`. */
  applied: string[];
  /** `CRAFT_<X>` names where both were set and differed; `CRAFT_<X>` was kept. */
  conflicts: string[];
}

/**
 * Fold `MUSKEG_<X>` into `CRAFT_<X>` in place and delete the `MUSKEG_<X>` keys.
 * Results hold names only, never values, so they are safe to log.
 */
export function applyMuskegEnvAliases(env: MutableEnv = process.env): MuskegEnvAliasResult {
  const applied: string[] = [];
  const conflicts: string[] = [];
  for (const key of Object.keys(env)) {
    if (!key.startsWith(MUSKEG_ENV_PREFIX) || key.length === MUSKEG_ENV_PREFIX.length) continue;
    const value = env[key];
    delete env[key];
    if (value === undefined || value === '') continue;
    const target = CRAFT_ENV_PREFIX + key.slice(MUSKEG_ENV_PREFIX.length);
    const existing = env[target];
    if (existing !== undefined && existing !== '') {
      if (existing !== value) conflicts.push(target);
      continue;
    }
    env[target] = value;
    applied.push(target);
  }
  return { applied, conflicts };
}

/** One-line warning for `conflicts` (names only), or null when there are none. */
export function formatMuskegEnvConflictWarning(conflicts: readonly string[]): string | null {
  if (conflicts.length === 0) return null;
  const names = conflicts.map((name) => `${MUSKEG_ENV_PREFIX}${name.slice(CRAFT_ENV_PREFIX.length)}`);
  return `[env] Ignoring ${names.join(', ')}: the matching CRAFT_* variable is also set and takes precedence.`;
}
