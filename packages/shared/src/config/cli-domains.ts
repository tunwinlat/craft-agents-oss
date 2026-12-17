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
 * Representative invocations of a CLI binary, derived from the domain policies.
 * Used to test (by behaviour, not by prefix) whether a user/default bash pattern
 * would auto-allow the CLI under the given command name.
 */
export function getCliProbeCommands(binary: string): string[] {
  const probes = [binary, `${binary} x`, `${binary} --help`, `${binary} --version`, `${binary} --discover`]
  for (const policy of Object.values(POLICIES)) {
    const { namespace } = policy
    probes.push(`${binary} ${namespace}`, `${binary} ${namespace} --help`, `${binary} ${namespace} x`)
    for (const action of [...policy.readActions, 'create', 'update', 'delete']) {
      probes.push(`${binary} ${namespace} ${action}`)
    }
  }
  return probes
}
