import { FEATURE_FLAGS } from '../feature-flags.ts'

export type CliDomainNamespace = 'label' | 'source' | 'skill' | 'automation' | 'permission' | 'theme'

export interface CliDomainPolicy {
  namespace: CliDomainNamespace
  helpCommand: string
  workspacePathScopes: string[]
  readActions: string[]
  quickExamples: string[]
  /** Optional workspace-relative paths guarded for direct Bash operations */
  bashGuardPaths?: string[]
}

const POLICIES: Record<CliDomainNamespace, CliDomainPolicy> = {
  label: {
    namespace: 'label',
    helpCommand: 'muskeg-hub label --help',
    workspacePathScopes: ['labels/**'],
    readActions: ['list', 'get', 'auto-rule-list', 'auto-rule-validate'],
    quickExamples: [
      'muskeg-hub label list',
      'muskeg-hub label create --name "Bug" --color "accent"',
      'muskeg-hub label update bug --json \'{"name":"Bug Report"}\'',
    ],
    bashGuardPaths: ['labels/**'],
  },
  source: {
    namespace: 'source',
    helpCommand: 'muskeg-hub source --help',
    workspacePathScopes: ['sources/**'],
    readActions: ['list', 'get', 'validate', 'test', 'auth-help'],
    quickExamples: [
      'muskeg-hub source list',
      'muskeg-hub source get <slug>',
      'muskeg-hub source update <slug> --json "{...}"',
      'muskeg-hub source validate <slug>',
    ],
  },
  skill: {
    namespace: 'skill',
    helpCommand: 'muskeg-hub skill --help',
    workspacePathScopes: ['skills/**'],
    readActions: ['list', 'get', 'validate', 'where'],
    quickExamples: [
      'muskeg-hub skill list',
      'muskeg-hub skill get <slug>',
      'muskeg-hub skill update <slug> --json "{...}"',
      'muskeg-hub skill validate <slug>',
    ],
  },
  automation: {
    namespace: 'automation',
    helpCommand: 'muskeg-hub automation --help',
    workspacePathScopes: ['automations.json', 'automations-history.jsonl'],
    readActions: ['list', 'get', 'validate', 'history', 'last-executed', 'test', 'lint'],
    quickExamples: [
      'muskeg-hub automation list',
      'muskeg-hub automation create --event UserPromptSubmit --prompt "Summarize this prompt"',
      'muskeg-hub automation update <id> --json "{\"enabled\":false}"',
      'muskeg-hub automation history <id> --limit 20',
      'muskeg-hub automation validate',
    ],
    bashGuardPaths: ['automations.json', 'automations-history.jsonl'],
  },
  permission: {
    namespace: 'permission',
    helpCommand: 'muskeg-hub permission --help',
    workspacePathScopes: ['permissions.json', 'sources/*/permissions.json'],
    readActions: ['list', 'get', 'validate'],
    quickExamples: [
      'muskeg-hub permission list',
      'muskeg-hub permission get --source linear',
      'muskeg-hub permission add-mcp-pattern "list" --comment "All list ops" --source linear',
      'muskeg-hub permission validate',
    ],
    bashGuardPaths: ['permissions.json', 'sources/*/permissions.json'],
  },
  theme: {
    namespace: 'theme',
    helpCommand: 'muskeg-hub theme --help',
    workspacePathScopes: ['config.json', 'theme.json', 'themes/*.json'],
    readActions: ['get', 'validate', 'list-presets', 'get-preset'],
    quickExamples: [
      'muskeg-hub theme get',
      'muskeg-hub theme list-presets',
      'muskeg-hub theme set-color-theme nord',
      'muskeg-hub theme set-workspace-color-theme default',
      'muskeg-hub theme set-override --json "{\"accent\":\"#3b82f6\"}"',
    ],
    bashGuardPaths: ['config.json', 'theme.json', 'themes/*.json'],
  },
}

export const CLI_DOMAIN_POLICIES = POLICIES

export interface CliDomainScopeEntry {
  namespace: CliDomainNamespace
  scope: string
}

function dedupeScopes(scopes: string[]): string[] {
  return [...new Set(scopes)]
}

/**
 * Canonical workspace-relative path scopes owned by Muskeg Hub CLI domains.
 * Use these for file-path ownership checks to avoid drift across call sites.
 */
export const CRAFT_AGENTS_CLI_OWNED_WORKSPACE_PATH_SCOPES = dedupeScopes(
  Object.values(POLICIES).flatMap(policy => policy.workspacePathScopes)
)

/**
 * Canonical workspace-relative path scopes guarded for direct Bash operations.
 */
export const CRAFT_AGENTS_CLI_OWNED_BASH_GUARD_PATH_SCOPES = dedupeScopes(
  Object.values(POLICIES).flatMap(policy => policy.bashGuardPaths ?? [])
)

/**
 * Namespace-aware workspace scope entries for Muskeg Hub CLI owned paths.
 */
export const CRAFT_AGENTS_CLI_WORKSPACE_SCOPE_ENTRIES: CliDomainScopeEntry[] = Object.values(POLICIES)
  .flatMap(policy => policy.workspacePathScopes.map(scope => ({ namespace: policy.namespace, scope })))

/**
 * Namespace-aware Bash guard scope entries.
 */
export const CRAFT_AGENTS_CLI_BASH_GUARD_SCOPE_ENTRIES: CliDomainScopeEntry[] = Object.values(POLICIES)
  .flatMap(policy => (policy.bashGuardPaths ?? []).map(scope => ({ namespace: policy.namespace, scope })))

export interface BashPatternRule {
  pattern: string
  comment: string
}

/**
 * Derive the canonical Explore-mode read-only craft-agent bash patterns from
 * CLI domain policies. Keeps permissions regexes aligned with command metadata.
 *
 * Only the legacy `craft-agent` name is emitted. `muskeg-hub` is deliberately NOT
 * auto-allowed: the bare name collides with the desktop launcher, so it always asks.
 */
export function getCraftAgentReadOnlyBashPatterns(): BashPatternRule[] {
  const namespaces = Object.keys(POLICIES) as CliDomainNamespace[]
  const namespaceAlternation = namespaces.join('|')

  const rules: BashPatternRule[] = namespaces.map((namespace) => {
    const policy = POLICIES[namespace]
    const actions = policy.readActions.join('|')
    return {
      pattern: `^craft-agent\\s+${namespace}\\s+(${actions})\\b`,
      comment: `craft-agent ${namespace} read-only operations`,
    }
  })

  rules.push(
    { pattern: '^craft-agent\\s*$', comment: 'craft-agent bare invocation (prints help)' },
    { pattern: `^craft-agent\\s+(${namespaceAlternation})\\s*$`, comment: 'craft-agent entity help' },
    { pattern: `^craft-agent\\s+(${namespaceAlternation})\\s+--help\\b`, comment: 'craft-agent entity help flags' },
    { pattern: '^craft-agent\\s+--(help|version|discover)\\b', comment: 'craft-agent global flags' },
  )

  return rules
}

export function getCliDomainPolicy(namespace: CliDomainNamespace): CliDomainPolicy {
  return POLICIES[namespace]
}

/**
 * Whether a command word names a CLI that must never be auto-allowed by a bash allow pattern.
 *
 * - `muskeg-hub` is never auto-allowed (the bare name collides with the desktop launcher),
 *   regardless of the feature flag.
 * - `craft-agent` (the legacy alias) is never auto-allowed while the CLI feature flag is off.
 *
 * The word is normalised first: basename after the last `/` or `\`, lowercased, surrounding
 * quotes and trailing dots/spaces removed (Windows ignores them), and a `.cmd|.bat|.exe|.ps1`
 * extension stripped. This is applied at match time by the bash and PowerShell validators, so
 * it cannot be bypassed by the shape of a user regex.
 */
export function isNeverAutoAllowedCli(word: string): boolean {
  const base = normalizeCommandWord(word)
  if (base === 'muskeg-hub') return true
  if (base === 'craft-agent') return !FEATURE_FLAGS.craftAgentsCli
  return false
}

function normalizeCommandWord(word: string): string {
  const unquoted = word.trim().replace(/^['"]+|['"]+$/g, '')
  const base = unquoted.slice(Math.max(unquoted.lastIndexOf('/'), unquoted.lastIndexOf('\\')) + 1)
  return base.toLowerCase().replace(/[. ]+$/, '').replace(/\.(cmd|bat|exe|ps1)$/, '')
}

/** Commands that run another command given as an argument. */
const WRAPPER_COMMANDS = new Set([
  'command', 'builtin', 'exec', 'env', 'nice', 'nohup', 'timeout', 'time', 'stdbuf', 'xargs', 'sudo', 'doas',
  // Beyond the required set: shells with -c, and a few more launchers
  'eval', 'setsid', 'ionice', 'watch', 'bash', 'sh', 'zsh', 'dash', 'ksh',
])

/**
 * If `words` (command name followed by its arguments) invokes a never-auto-allowed CLI, return
 * the offending command name; otherwise null.
 *
 * Checks the command name itself. When the name is a wrapper (`env`, `sudo`, `timeout`, `xargs`,
 * `bash -c` ...), also checks the wrapped command. This is deliberately conservative: instead of
 * working out which option takes a value (`nice -n 5 CMD`, `timeout -s KILL 5 CMD`, `sudo -u bob CMD`),
 * it tests every argument that is not an option (`-x`) or a `K=V` assignment, and every
 * whitespace-separated token inside one (so `bash -c 'muskeg-hub x'` is caught). That covers
 * the duration of `timeout` as well. The cost is a rare false positive such as `xargs grep muskeg-hub`,
 * which then needs approval instead of being auto-allowed — the safe direction.
 */
export function findNeverAutoAllowedCli(words: string[]): string | null {
  const [name, ...args] = words
  if (!name) return null
  if (isNeverAutoAllowedCli(name)) return normalizeCommandWord(name)
  if (!WRAPPER_COMMANDS.has(normalizeCommandWord(name))) return null
  for (const arg of args) {
    if (arg.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) continue
    for (const token of arg.split(/\s+/)) {
      if (token && isNeverAutoAllowedCli(token)) return normalizeCommandWord(token)
    }
  }
  return null
}

/** Explanation shown when a command is refused because it names a never-auto-allowed CLI. */
export function neverAutoAllowedCliReason(cli: string): string {
  return cli === 'muskeg-hub'
    ? 'muskeg-hub always requires approval'
    : 'craft-agent (legacy alias) requires approval while the CLI feature is disabled'
}
