/**
 * Lets Muskeg Hub names stand in for the build's Craft env vars.
 *
 * `VITE_MUSKEG_<X>` maps to `VITE_CRAFT_<X>` and `MUSKEG_<X>` to `CRAFT_<X>`, following the
 * project-wide rule: the Craft name wins. A Muskeg value only fills a Craft name that is unset or
 * empty, an empty Muskeg value never counts, and when both are set to different values a warning
 * names the key (never the value). The Muskeg copy is then removed, so the rest of the build (and
 * the bundle, through `import.meta.env`) only ever sees the Craft names it already reads. Builds
 * that set only `CRAFT_*` names are unaffected.
 * Only `process.env` is read: a `VITE_MUSKEG_*` set in a Vite `.env` file is not aliased; use the `VITE_CRAFT_*` name there.
 */
export function applyMuskegEnvAliases(
  env: Record<string, string | undefined>,
  warn: (message: string) => void = message => console.warn(message),
): void {
  for (const key of Object.keys(env)) {
    const target = craftName(key)
    if (!target) continue
    const value = env[key]
    delete env[key]
    if (value === undefined || value === '') continue
    const current = env[target]
    if (current === undefined || current === '') {
      env[target] = value
    } else if (current !== value) {
      warn(`[env] ${key} and ${target} are both set to different values; using ${target}.`)
    }
  }
}

function craftName(key: string): string | null {
  if (key.startsWith('VITE_MUSKEG_')) return `VITE_CRAFT_${key.slice('VITE_MUSKEG_'.length)}`
  if (key.startsWith('MUSKEG_')) return `CRAFT_${key.slice('MUSKEG_'.length)}`
  return null
}
