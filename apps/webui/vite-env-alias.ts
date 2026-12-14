/**
 * Lets Muskeg Hub names stand in for the build's Craft env vars.
 *
 * `VITE_MUSKEG_<X>` is copied to `VITE_CRAFT_<X>` and `MUSKEG_<X>` to `CRAFT_<X>`; when both are
 * set, the Muskeg name wins. The Muskeg copy is then removed, so the rest of the build (and the
 * bundle, through `import.meta.env`) only ever sees the Craft names it already reads. Builds that
 * set only `CRAFT_*` names are unaffected.
 */
export function applyMuskegEnvAliases(env: Record<string, string | undefined>): void {
  for (const key of Object.keys(env)) {
    const target = craftName(key)
    if (!target) continue
    const value = env[key]
    if (value !== undefined) env[target] = value
    delete env[key]
  }
}

function craftName(key: string): string | null {
  if (key.startsWith('VITE_MUSKEG_')) return `VITE_CRAFT_${key.slice('VITE_MUSKEG_'.length)}`
  if (key.startsWith('MUSKEG_')) return `CRAFT_${key.slice('MUSKEG_'.length)}`
  return null
}
