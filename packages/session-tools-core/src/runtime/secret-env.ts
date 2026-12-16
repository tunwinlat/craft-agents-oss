/**
 * Secret environment variable names, in one place.
 *
 * - The release build-env guard (`scripts/release/check-build-env.ts`, `bun run release:check-env`)
 *   fails a release build when any {@link FORBIDDEN_BUILD_ENV} variable is set.
 * - The child-process filters strip the secret ones from every process Craft starts that runs
 *   third-party or model-directed code: MCP servers, sandboxed scripts, and the agent subprocesses
 *   whose shells run commands. A secret in the app's own build or runtime environment (an OAuth
 *   client secret from a dev `.env`, a signing password on a build machine) never reaches them.
 *
 * Pure module: no I/O, no workspace imports, so the release script and `@craft-agent/shared` can
 * both import it.
 */

export interface EnvNameRule {
  /** Exact name, `PREFIX*`, `*SUFFIX` or `*INFIX*` (case-insensitive: Windows env names are). */
  name: string
  why: string
}

export interface BuildEnvRule extends EnvNameRule {
  /**
   * True when the variable holds a credential or secret value: it is also stripped from child
   * processes (`CHILD_ENV_DENY_RULES`). False for build switches (no secret, nothing to strip).
   */
  secret: boolean
  /**
   * A standard user credential (Azure identity, Apple ID) that people keep in their own environment
   * for `az`, Terraform and similar CLIs. Still forbidden in release builds and stripped from tool
   * processes, but an agent's shell keeps it, as it keeps GH_TOKEN.
   */
  userCredential?: true
}

/** Case-insensitive match of an env name against an exact, `PREFIX*`, `*SUFFIX` or `*INFIX*` rule. */
export function matchesEnvName(rule: string, name: string): boolean {
  const n = name.toUpperCase()
  const r = rule.toUpperCase()
  if (r.length > 2 && r.startsWith('*') && r.endsWith('*')) return n.includes(r.slice(1, -1))
  if (r.startsWith('*')) return n.endsWith(r.slice(1))
  if (r.endsWith('*')) return n.startsWith(r.slice(0, -1))
  return n === r
}

const INLINED_MAIN = 'inlined into main.cjs by scripts/electron-build-main.ts'
const INLINED_WIN = 'inlined by build-win.ps1/scripts/build/win32.ts and the apps/electron build:main script'
const SIGNING = 'code signing changes the update contract (docs/releasing.md §8); not used in 1.0.x'

/**
 * Variables that must be empty or unset in a release build's environment (contract:
 * docs/releasing.md §4). Edit this list to change the policy; mark each entry `secret` so the
 * child-process filters pick it up. MICROSOFT_OAUTH_CLIENT_ID is deliberately absent here (public
 * PKCE client, allowed in builds); child processes still never get it (`*_OAUTH_*`).
 */
export const FORBIDDEN_BUILD_ENV: readonly BuildEnvRule[] = [
  { name: '*_OAUTH_CLIENT_SECRET', secret: true, why: `OAuth client secrets are never shipped (Slack/Microsoft ${INLINED_MAIN}; Google/Slack ${INLINED_WIN})` },
  { name: 'GOOGLE_OAUTH_CLIENT_ID', secret: true, why: `${INLINED_WIN}; owner decision: unset for now` },
  { name: 'SLACK_OAUTH_CLIENT_ID', secret: true, why: `${INLINED_MAIN} and ${INLINED_WIN}; owner decision: unset for now` },
  { name: 'SENTRY_ELECTRON_INGEST_URL', secret: true, why: `${INLINED_MAIN}; release builds must not report to a Sentry project` },
  { name: 'CRAFT_DEV_RUNTIME', secret: false, why: `${INLINED_MAIN}; dev-runtime switch must not ship` },
  { name: 'MUSKEG_ALLOW_SENTRY', secret: false, why: 'turns the Sentry-DSN check in the build scripts (scripts/check-bundle-telemetry.ts) into a warning' },
  { name: 'CRAFT_ALLOW_SENTRY', secret: false, why: 'legacy alias of MUSKEG_ALLOW_SENTRY' },
  { name: 'SENTRY_AUTH_TOKEN', secret: true, why: 'Sentry source-map upload credential (apps/electron/vite.config.ts, plugin disabled); not needed' },
  { name: 'SENTRY_ORG', secret: false, why: 'Sentry source-map upload setting (apps/electron/vite.config.ts); no Sentry in release builds' },
  { name: 'SENTRY_PROJECT', secret: false, why: 'Sentry source-map upload setting (apps/electron/vite.config.ts); no Sentry in release builds' },
  { name: 'CSC_LINK', secret: true, why: `electron-builder signing certificate; ${SIGNING}` },
  { name: 'CSC_KEY_PASSWORD', secret: true, why: `electron-builder signing certificate password; ${SIGNING}` },
  { name: 'WIN_CSC_LINK', secret: true, why: `electron-builder Windows signing certificate; ${SIGNING}` },
  { name: 'WIN_CSC_KEY_PASSWORD', secret: true, why: `electron-builder Windows signing certificate password; ${SIGNING}` },
  { name: 'CSC_NAME', secret: false, why: `electron-builder signing identity (build-dmg.sh); ${SIGNING}` },
  { name: 'AZURE_TENANT_ID', secret: true, userCredential: true, why: `Azure Trusted Signing credential; ${SIGNING}` },
  { name: 'AZURE_CLIENT_ID', secret: true, userCredential: true, why: `Azure Trusted Signing credential; ${SIGNING}` },
  { name: 'AZURE_CLIENT_SECRET', secret: true, userCredential: true, why: `Azure Trusted Signing credential; ${SIGNING}` },
  { name: 'AZURE_CLIENT_CERTIFICATE_PATH', secret: true, userCredential: true, why: `Azure Trusted Signing credential; ${SIGNING}` },
  { name: 'AZURE_CLIENT_CERTIFICATE_PASSWORD', secret: true, userCredential: true, why: `Azure Trusted Signing credential; ${SIGNING}` },
  { name: 'AZURE_USERNAME', secret: true, userCredential: true, why: `Azure Trusted Signing credential; ${SIGNING}` },
  { name: 'AZURE_PASSWORD', secret: true, userCredential: true, why: `Azure Trusted Signing credential; ${SIGNING}` },
  { name: 'APPLE_*', secret: true, userCredential: true, why: `macOS signing/notarization (APPLE_ID, APPLE_APP_SPECIFIC_PASSWORD, APPLE_TEAM_ID, APPLE_SIGNING_IDENTITY, APPLE_API_KEY*: build-dmg.sh, electron-builder); ${SIGNING}` },
  { name: 'NOTARIZE', secret: false, why: `turns on macOS notarization (build-dmg.sh, scripts/build/darwin.ts); ${SIGNING}` },
  { name: 'S3_VERSIONS_BUCKET_*', secret: true, why: 'upstream S3 upload credentials (scripts/build/common.ts uploadToS3, build-*.sh --upload); releases go to GitHub only' },
]

/** Only forbidden in a release build with --forbid-github-token: the runner may legitimately provide them. */
export const GITHUB_TOKEN_VARS: readonly EnvNameRule[] = [
  { name: 'GH_TOKEN', why: 'electron-builder would use it to publish; builds pass --publish never and need no token' },
  { name: 'GITHUB_TOKEN', why: 'electron-builder would use it to publish; builds pass --publish never and need no token' },
]

/** Any OAuth client ID or secret for an integration (GOOGLE_, SLACK_, MICROSOFT_OAUTH_CLIENT_*, ...). */
export const OAUTH_ENV_RULE = '*_OAUTH_*'

/** Release-build secrets that are standard user credentials (`userCredential`): tool processes only. */
export const USER_CREDENTIAL_ENV_RULES: readonly string[] = FORBIDDEN_BUILD_ENV
  .filter((rule) => rule.secret && rule.userCredential)
  .map((rule) => rule.name)

/**
 * Rules stripped from every child process Craft starts, agent subprocesses included: OAuth client
 * IDs and secrets, every build/signing secret the release guard checks for except the standard user
 * credentials (USER_CREDENTIAL_ENV_RULES), the Native Codex profile location (its `auth.json` holds
 * the ChatGPT sign-in) and the Codex bridge's per-session MCP secret. A process that needs one of
 * these (the Codex app-server, the bridge) gets it set explicitly.
 */
export const CHILD_ENV_DENY_RULES: readonly string[] = [
  OAUTH_ENV_RULE,
  ...FORBIDDEN_BUILD_ENV.filter((rule) => rule.secret && !rule.userCredential).map((rule) => rule.name),
  'CODEX_HOME',
  'CRAFT_MCP_SECRET',
  'MUSKEG_MCP_SECRET',
]

/**
 * Generic secret-looking suffixes. Stripped from tool processes only: an agent's shell keeps them,
 * because users rely on inherited tokens there (the `gh` CLI with GH_TOKEN, for one).
 */
export const GENERIC_SECRET_SUFFIX_RULES: readonly string[] = [
  '*_TOKEN',
  '*_SECRET',
  '*_PASSWORD',
  '*_API_KEY',
  '*_PRIVATE_KEY',
]

/**
 * Craft server secrets in every form: `CRAFT_<X>`, `CRAFT_<X>_FILE` and the `MUSKEG_` aliases.
 * Mirrors SERVER_SECRET_ENV_KEYS_ALL_FORMS in @craft-agent/shared (config/server-secrets.ts);
 * a test there checks the two agree.
 */
export const SERVER_SECRET_ENV_NAMES: readonly string[] = [
  'CRAFT_SERVER_TOKEN',
  'CRAFT_WEBUI_PASSWORD',
  'CRAFT_WEBUI_SESSION_SECRET',
].flatMap((key) => {
  const muskeg = `MUSKEG_${key.slice('CRAFT_'.length)}`
  return [key, `${key}_FILE`, muskeg, `${muskeg}_FILE`]
})

/**
 * Rules stripped from tool processes (MCP servers, sandboxed scripts) on top of
 * {@link CHILD_ENV_DENY_RULES}: the standard user credentials, anything with a generic secret suffix, the LLM and cloud
 * credentials the agent itself may run with, common API tokens, and the Craft server secrets. A
 * tool that needs one gets it through its own config (an MCP source's `env`), never by inheritance.
 */
export const TOOL_ENV_DENY_RULES: readonly string[] = [
  ...CHILD_ENV_DENY_RULES,
  ...USER_CREDENTIAL_ENV_RULES,
  ...GENERIC_SECRET_SUFFIX_RULES,
  // Craft agent auth
  'ANTHROPIC_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN',
  // AWS credentials
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  // Common API keys and tokens
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'OPENAI_API_KEY',
  'GOOGLE_API_KEY',
  'STRIPE_SECRET_KEY',
  'NPM_TOKEN',
  ...SERVER_SECRET_ENV_NAMES,
]

export interface EnvFilterOptions {
  /**
   * Names (exact, case-insensitive) kept even when a rule matches: an agent's own LLM credential,
   * such as CLAUDE_CODE_OAUTH_TOKEN for the Claude CLI, which matches `*_OAUTH_*`.
   */
  allow?: readonly string[]
}

/** Whether `name` matches one of `rules` and isn't in `allow`. */
export function isDeniedEnvName(name: string, rules: readonly string[], opts: EnvFilterOptions = {}): boolean {
  const upper = name.toUpperCase()
  if (opts.allow?.some((allowed) => allowed.toUpperCase() === upper)) return false
  return rules.some((rule) => matchesEnvName(rule, name))
}

/** A shallow copy of `env` without the variables `rules` deny (and without undefined values). */
export function withoutDeniedEnv<T extends Record<string, string | undefined>>(
  env: T,
  rules: readonly string[],
  opts: EnvFilterOptions = {},
): T {
  const result: Record<string, string | undefined> = {}
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || isDeniedEnvName(key, rules, opts)) continue
    result[key] = value
  }
  return result as T
}

/** The environment for an MCP server or sandboxed script: `env` without {@link TOOL_ENV_DENY_RULES}. */
export function withoutToolSecrets(env: Record<string, string | undefined>): Record<string, string> {
  return withoutDeniedEnv(env, TOOL_ENV_DENY_RULES) as Record<string, string>
}
