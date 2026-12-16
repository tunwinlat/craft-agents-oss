/**
 * Environments for the child processes Craft starts that run third-party or model-directed code.
 *
 * The deny rules live in `@craft-agent/session-tools-core/secret-env` (one list, shared with the
 * release build-env guard). Two profiles:
 *
 * - Tool processes (MCP servers, the MCP connection test, sandboxed scripts): no inherited
 *   credentials at all. A tool that needs one gets it through its own config.
 * - Agent subprocesses (the Claude CLI, the Pi agent server): their shells run commands with this
 *   environment, so OAuth client IDs and secrets (`*_OAUTH_*`), the release build secrets and the
 *   Craft server secrets are stripped. The agent's own LLM credential (named by the caller) is kept.
 */

import {
  CHILD_ENV_DENY_RULES,
  withoutDeniedEnv,
  withoutToolSecrets,
} from '@craft-agent/session-tools-core/secret-env'
import { withoutCraftServerSecrets } from './server-secrets.ts'

/** `env` for an MCP server or sandboxed tool: no inherited credentials, no undefined values. */
export function toolSubprocessEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  return withoutCraftServerSecrets(withoutToolSecrets(env)) as Record<string, string>
}

/**
 * `env` for an agent subprocess: without OAuth client credentials, release build secrets and
 * Craft server secrets. `ownAuthKeys` are the agent's own LLM credential variables (kept even when
 * a rule matches, e.g. CLAUDE_CODE_OAUTH_TOKEN for the Claude CLI).
 */
export function agentSubprocessEnv(env: NodeJS.ProcessEnv, ownAuthKeys: readonly string[] = []): NodeJS.ProcessEnv {
  return withoutCraftServerSecrets(withoutDeniedEnv({ ...env }, CHILD_ENV_DENY_RULES, { allow: ownAuthKeys }))
}
