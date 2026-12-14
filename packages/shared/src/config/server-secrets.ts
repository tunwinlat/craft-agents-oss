/**
 * Craft server secrets and the environment of the processes Craft starts.
 *
 * The server token is the RPC bearer token and, unless a separate password is set, the Web UI
 * login password. An agent runs shell commands, so whatever its process inherits a prompt-injected
 * page or file can make it print. These variables therefore never reach an agent subprocess.
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/** Environment variables that hold Craft server secrets. */
export const CRAFT_SERVER_SECRET_ENV_KEYS = [
  'CRAFT_SERVER_TOKEN',
  'CRAFT_WEBUI_PASSWORD',
  'CRAFT_WEBUI_SESSION_SECRET',
] as const

export type CraftServerSecretEnvKey = typeof CRAFT_SERVER_SECRET_ENV_KEYS[number]

/**
 * Every env name that can carry a server secret or point at one: `CRAFT_<X>`, `CRAFT_<X>_FILE`
 * and the `MUSKEG_` aliases of both. The alias layer (`env-aliases.ts`) already folds and deletes
 * `MUSKEG_*` at process start; listing them here is defence in depth for child environments.
 */
export const SERVER_SECRET_ENV_KEYS_ALL_FORMS: readonly string[] = CRAFT_SERVER_SECRET_ENV_KEYS.flatMap((key) => {
  const muskeg = `MUSKEG_${key.slice('CRAFT_'.length)}`
  return [key, `${key}_FILE`, muskeg, `${muskeg}_FILE`]
})

/** A copy of `env` without the Craft server secrets, for a child process's environment. */
export function withoutCraftServerSecrets(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = { ...env }
  for (const key of SERVER_SECRET_ENV_KEYS_ALL_FORMS) delete result[key]
  return result
}

/**
 * Read the Craft server secrets and remove them from `env` (the live `process.env` by default),
 * so no process started afterwards inherits them. Empty values count as unset.
 *
 * Each secret comes from, in order:
 * 1. the variable itself (`CRAFT_SERVER_TOKEN`),
 * 2. a file named by `<NAME>_FILE` (`CRAFT_SERVER_TOKEN_FILE=/run/secrets/craft-token`),
 * 3. a systemd credential named after the variable (`LoadCredential=CRAFT_SERVER_TOKEN:/path`),
 *    read from `$CREDENTIALS_DIRECTORY`. Credential names stay `CRAFT_` (no `MUSKEG_` alias).
 *
 * `MUSKEG_SERVER_TOKEN` / `MUSKEG_SERVER_TOKEN_FILE` env vars are folded into the `CRAFT_`
 * names by `applyMuskegEnvAliases()` at process start (CRAFT wins). Any `MUSKEG_` form still
 * present (an entry point that skipped the alias layer) is deleted here too.
 *
 * Prefer 2 or 3: a value that arrived in the process environment stays in the environment block
 * the OS gave the process (Bun's synchronous spawns without an explicit `env` still pass it on),
 * whereas a value read from a file never enters it. A trailing newline in a file is ignored.
 */
export function takeCraftServerSecretsFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): Partial<Record<CraftServerSecretEnvKey, string>> {
  const secrets: Partial<Record<CraftServerSecretEnvKey, string>> = {}
  const credentialsDir = env.CREDENTIALS_DIRECTORY
  for (const key of CRAFT_SERVER_SECRET_ENV_KEYS) {
    const fileKey = `${key}_FILE`
    const value = env[key]
      || readSecretFile(env[fileKey], fileKey)
      || (credentialsDir ? readSecretFile(join(credentialsDir, key)) : undefined)
    if (value) secrets[key] = value
    delete env[key]
    delete env[fileKey]
  }
  for (const key of SERVER_SECRET_ENV_KEYS_ALL_FORMS) delete env[key]
  return secrets
}

/**
 * The contents of a secret file without the trailing newline. A missing systemd credential is
 * simply unset; a file named explicitly (`<NAME>_FILE`) must be readable.
 */
function readSecretFile(path: string | undefined, explicitFrom?: string): string | undefined {
  if (!path) return undefined
  try {
    return readFileSync(path, 'utf8').replace(/\r?\n$/, '') || undefined
  } catch (error) {
    if (!explicitFrom) return undefined
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(`Cannot read ${explicitFrom} (${path}): ${reason}`)
  }
}
