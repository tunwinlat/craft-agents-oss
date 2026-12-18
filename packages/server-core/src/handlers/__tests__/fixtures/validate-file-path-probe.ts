/**
 * Run by validate-file-path-default-config-dir.test.ts in a child `bun` process whose HOME and
 * CRAFT_CONFIG_DIR are set before start (Bun caches os.homedir() at startup, so a test cannot move
 * it in-process). Prints, as JSON, whether `validateFilePath` resolved or rejected each argument.
 */
import { validateFilePath } from '../../utils'

const out: Record<string, string> = {}
for (const target of process.argv.slice(2)) {
  try {
    out[target] = `resolved:${await validateFilePath(target)}`
  } catch (e) {
    out[target] = `rejected:${(e as Error).message}`
  }
}
console.log(JSON.stringify(out))
