/**
 * Side-effect entry: fold `MUSKEG_*` env vars into `CRAFT_*` on import.
 *
 * Import this FIRST in a process entry point (before any module that reads
 * `process.env` at load time, e.g. `config/paths.ts`):
 *
 *   import '@craft-agent/shared/config/apply-env-aliases'
 *
 * ES module imports evaluate in source order, so a bare first import runs before
 * the rest of the entry's dependency graph (Bun and esbuild's CJS output both keep
 * this order). See `env-aliases.ts` for the rules.
 */

import { applyMuskegEnvAliases, formatMuskegEnvConflictWarning } from './env-aliases.ts';

const warning = formatMuskegEnvConflictWarning(applyMuskegEnvAliases(process.env).conflicts);
if (warning) console.warn(warning);
