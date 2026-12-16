/**
 * Shared Utilities for Automations System
 *
 * Common helper functions used by both the legacy functional API (index.ts)
 * and the new Event Bus handlers (command-handler.ts, prompt-handler.ts).
 */

import { join } from 'node:path';
import type { BaseEventPayload } from './event-bus.ts';
import type { AutomationEvent, AutomationMatcher, PromptReferences, AgentEvent, SdkAutomationInput } from './types.ts';
import { matchesCron } from './cron-matcher.ts';
import { evaluateConditions } from './conditions.ts';
import { SERVER_SECRET_ENV_KEYS_ALL_FORMS } from '../config/server-secrets.ts';
import {
  applyMuskegEnvAliases,
  formatMuskegEnvConflictWarning,
  CRAFT_ENV_PREFIX,
  MUSKEG_ENV_PREFIX,
} from '../config/env-aliases.ts';

// ============================================================================
// String Utilities
// ============================================================================

/**
 * Convert camelCase to SNAKE_CASE.
 *
 * @example
 * toSnakeCase('newStatus') // 'new_status'
 * toSnakeCase('toolName')  // 'tool_name'
 */
export function toSnakeCase(str: string): string {
  return str.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
}

/**
 * Expand environment variables in a string.
 * Supports both $VAR and ${VAR} syntax; unknown variables become ''.
 *
 * One pass: an inserted value is never expanded again, so a session named
 * `$CRAFT_WH_SLACK_URL` stays that text instead of pulling in a webhook secret,
 * and values containing `$` arrive intact.
 *
 * @example
 * expandEnvVars('Hello $NAME', { NAME: 'World' }) // 'Hello World'
 * expandEnvVars('${GREETING} World', { GREETING: 'Hi' }) // 'Hi World'
 */
export function expandEnvVars(str: string, env: Record<string, string>): string {
  return str.replace(
    /\$\{([^}]+)\}|\$([A-Z_][A-Z0-9_]*)/gi,
    (_, braced: string | undefined, bare: string | undefined) => {
      // Own properties only: `${__proto__}` / `${constructor}` must not reach Object.prototype.
      const name = (braced ?? bare)!;
      return Object.hasOwn(env, name) ? (env[name] ?? '') : '';
    },
  );
}

/**
 * Expand environment variables in every string of a JSON value (object keys
 * included). Never expand serialized JSON: a value with a quote or a newline
 * would break it, or add fields.
 */
export function expandEnvVarsInJson(value: unknown, env: Record<string, string>): unknown {
  if (typeof value === 'string') return expandEnvVars(value, env);
  if (Array.isArray(value)) return value.map(item => expandEnvVarsInJson(item, env));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [expandEnvVars(key, env), expandEnvVarsInJson(item, env)]),
    );
  }
  return value;
}

// ============================================================================
// Prompt Utilities
// ============================================================================

/**
 * Parse @mentions from a prompt (sources and skills both use @name syntax).
 *
 * Syntax:
 * - @name - references a source or skill (e.g., @linear, @github, @commit, @review-pr)
 *
 * References are case-insensitive and support hyphens (e.g., @my-source, @my-skill).
 * The caller should resolve which mentions are sources vs skills based on available configurations.
 */
export function parsePromptReferences(prompt: string): PromptReferences {
  const mentions: string[] = [];

  // Match @name (word characters and hyphens)
  // Avoid matching email addresses by requiring whitespace or start of string before @
  const matches = prompt.matchAll(/(?:^|[\s(])@([a-zA-Z][a-zA-Z0-9-]*)/g);
  for (const match of matches) {
    const captured = match[1];
    if (captured) {
      const mention = captured.toLowerCase();
      if (!mentions.includes(mention)) {
        mentions.push(mention);
      }
    }
  }

  return { mentions };
}

// ============================================================================
// Event Matching Utilities
// ============================================================================

/**
 * Get the match value for regex matching based on event type.
 * Uses the most complete version with data.data?.tool_name fallback for tool events.
 *
 * Accepts both plain data objects (legacy API) and BaseEventPayload (handler API).
 */
export function getMatchValue(event: AutomationEvent, data: Record<string, unknown>): string {
  switch (event) {
    case 'LabelAdd':
    case 'LabelRemove':
      return String(data.label ?? '');
    case 'LabelConfigChange':
      return ''; // Always matches
    case 'PermissionModeChange':
      return String(data.newMode ?? '');
    case 'FlagChange':
      return String(data.isFlagged ?? false);
    case 'SessionStatusChange':
      return String(data.newStatus ?? data.newState ?? '');
    case 'PreToolUse':
    case 'PostToolUse':
      return String(data.toolName ?? (data.data as Record<string, unknown>)?.tool_name ?? '');
    case 'SchedulerTick':
      // SchedulerTick uses cron matching, not regex
      return '';
    default:
      return JSON.stringify(data);
  }
}

/**
 * Get the match value for SDK agent events.
 * Mirrors the Claude SDK's `fieldToMatch` per event — each event type matches
 * against a specific field from the input.
 */
export function getMatchValueForSdkInput(event: AgentEvent, input: SdkAutomationInput): string {
  switch (event) {
    case 'PreToolUse':
    case 'PostToolUse':
    case 'PostToolUseFailure':
    case 'PermissionRequest':
      return input.tool_name ?? '';
    case 'Notification':
      return input.message ?? '';
    case 'SessionStart':
      return input.source ?? '';
    case 'SubagentStart':
    case 'SubagentStop':
      return input.agent_type ?? '';
    default:
      // UserPromptSubmit, Stop, SessionEnd — no meaningful match field
      return '';
  }
}

export interface MatcherContext {
  /** Precomputed value used for regex matching */
  matchValue: string;
  /** Payload used for condition evaluation */
  payload: Record<string, unknown>;
  /** Fallback timezone source for time conditions */
  matcherTimezone?: string;
}

/**
 * Base matcher predicate (enabled flag + regex/cron). Intentionally internal.
 *
 * Do not call directly from feature code. Use matcherMatchesWithContext()/adapters
 * so condition gating is never bypassed.
 */
function matchesBasePredicate(matcher: AutomationMatcher, event: AutomationEvent, matchValue: string): boolean {
  if (matcher.enabled === false) return false;
  if (event === 'SchedulerTick') {
    return !!matcher.cron && matchesCron(matcher.cron, matcher.timezone);
  }
  if (!matcher.matcher) return true; // No matcher means match all
  try {
    return new RegExp(matcher.matcher).test(matchValue);
  } catch {
    return false; // Invalid regex — skip
  }
}

/**
 * Canonical matcher evaluation pipeline used by all automation entry points.
 */
export function matcherMatchesWithContext(
  matcher: AutomationMatcher,
  event: AutomationEvent,
  context: MatcherContext,
): boolean {
  if (!matchesBasePredicate(matcher, event, context.matchValue)) return false;

  if (matcher.conditions?.length) {
    return evaluateConditions(matcher.conditions, {
      payload: context.payload,
      matcherTimezone: context.matcherTimezone ?? matcher.timezone,
    });
  }

  return true;
}

/**
 * App-event adapter for canonical matcher evaluation.
 */
export function matcherMatches(matcher: AutomationMatcher, event: AutomationEvent, data: Record<string, unknown>): boolean {
  return matcherMatchesWithContext(matcher, event, {
    matchValue: getMatchValue(event, data),
    payload: data,
    matcherTimezone: matcher.timezone,
  });
}

/**
 * SDK agent-event adapter for canonical matcher evaluation.
 */
export function matcherMatchesSdk(matcher: AutomationMatcher, event: AgentEvent, input: SdkAutomationInput): boolean {
  return matcherMatchesWithContext(matcher, event, {
    matchValue: getMatchValueForSdkInput(event, input),
    payload: input as unknown as Record<string, unknown>,
    matcherTimezone: matcher.timezone,
  });
}

// ============================================================================
// Environment Variable Utilities
// ============================================================================

/** Keys skipped when iterating payload fields for env vars */
const PAYLOAD_SKIP_KEYS = new Set(['sessionId', 'sessionName', 'workspaceId', 'timestamp']);

/**
 * Server secrets are CRAFT_* / MUSKEG_* names too, but never reach a prompt,
 * webhook or script: skipped even if an event payload field would map onto one.
 */
const SERVER_SECRET_KEYS: ReadonlySet<string> = new Set(SERVER_SECRET_ENV_KEYS_ALL_FORMS);

/**
 * Add the `MUSKEG_<X>` twin of every `CRAFT_<X>` key in `env` (same value).
 *
 * Explicit by construction: it only visits keys of the env object the caller
 * just built from event payloads and workspace paths. It is never pointed at
 * process.env, so a generic "copy every CRAFT_* to MUSKEG_*" cannot leak
 * through here. `CRAFT_*` stays the legacy name and keeps working.
 */
function addMuskegAliases(env: Record<string, string>): void {
  for (const key of Object.keys(env)) {
    if (!key.startsWith(CRAFT_ENV_PREFIX)) continue;
    if (SERVER_SECRET_KEYS.has(key)) {
      delete env[key];
      continue;
    }
    env[MUSKEG_ENV_PREFIX + key.slice(CRAFT_ENV_PREFIX.length)] = env[key]!;
  }
}

/**
 * `<X>` of `CRAFT_<X>` names that payload fields may not produce: webhook secrets
 * (`WH_*`), the workspace/page paths set by applyWorkspaceAndPageEnv (`WORKSPACE_PATH`,
 * `PAGE_*`) and the event's own `EVENT` / `EVENT_DATA`.
 */
function isReservedPayloadSuffix(suffix: string): boolean {
  return suffix.startsWith('WH_')
    || suffix.startsWith('PAGE_')
    || suffix === 'WORKSPACE_PATH'
    || suffix === 'EVENT'
    || suffix === 'EVENT_DATA';
}

/**
 * The event's variables, shared by prompt, webhook and script actions: event
 * info, session metadata, scheduler time and payload fields, as raw text.
 * Every `CRAFT_<X>` (legacy name) also comes as `MUSKEG_<X>` with the same value.
 */
function buildBaseEventEnv(event: AutomationEvent, payload: BaseEventPayload): Record<string, string> {
  const env: Record<string, string> = {
    CRAFT_EVENT: event,
    CRAFT_EVENT_DATA: JSON.stringify(payload),
  };

  if (payload.sessionId) env.CRAFT_SESSION_ID = payload.sessionId;
  if (payload.sessionName) env.CRAFT_SESSION_NAME = payload.sessionName;
  if (payload.workspaceId) env.CRAFT_WORKSPACE_ID = payload.workspaceId;

  // Session metadata as JSON
  const sessionMetadata: Record<string, string> = {};
  if (payload.sessionId) sessionMetadata.id = payload.sessionId;
  if (payload.sessionName) sessionMetadata.name = payload.sessionName;
  if (Object.keys(sessionMetadata).length > 0) {
    env.CRAFT_SESSION_METADATA = JSON.stringify(sessionMetadata);
  }

  // Local time for scheduler events
  if (event === 'SchedulerTick') {
    const now = new Date();
    env.CRAFT_LOCAL_TIME = now.toLocaleTimeString('en-US', { hour12: false, hour: '2-digit', minute: '2-digit' });
    env.CRAFT_LOCAL_DATE = now.toISOString().split('T')[0]!;
  }

  // Payload fields as CRAFT_ vars. A payload key must never land on a name this
  // module owns elsewhere (webhook secrets, workspace/page paths, event data, server secrets).
  for (const [key, value] of Object.entries(payload)) {
    if (PAYLOAD_SKIP_KEYS.has(key)) continue;
    const suffix = toSnakeCase(key).toUpperCase();
    const envKey = `CRAFT_${suffix}`;
    if (isReservedPayloadSuffix(suffix) || SERVER_SECRET_KEYS.has(envKey)) continue;
    env[envKey] = typeof value === 'string' ? value : String(value);
  }

  // Mirrored last so MUSKEG_X always equals CRAFT_X, payload overrides included.
  addMuskegAliases(env);
  return env;
}

/**
 * Variables for prompt actions: the event's CRAFT_* / MUSKEG_* variables only, as raw text.
 *
 * The prompt text, labels and Telegram topic name are expanded with these, and
 * the result goes to the model, the session and Telegram. So no process
 * environment — in the app it holds the connection's OAuth token or API key
 * (ClaudeAgent.postInit sets them), and `$CLAUDE_CODE_OAUTH_TOKEN` in a prompt
 * used to expand to the real token — and no CRAFT_WH_* / MUSKEG_WH_* webhook secrets (nor the server token under either prefix). Values are not shell-escaped: prompts are not a
 * shell (the old escaping put backslashes into session names and labels).
 */
export function buildPromptEnv(event: AutomationEvent, payload: BaseEventPayload): Record<string, string> {
  return buildBaseEventEnv(event, payload);
}

/** Webhook secret names: `CRAFT_WH_<X>` (legacy) and `MUSKEG_WH_<X>`. */
const WEBHOOK_SECRET_INFIX = 'WH_';
const CRAFT_WH_PREFIX = CRAFT_ENV_PREFIX + WEBHOOK_SECRET_INFIX;
const MUSKEG_WH_PREFIX = MUSKEG_ENV_PREFIX + WEBHOOK_SECRET_INFIX;

/** Conflict warnings already printed this process (names only), so per-event builds don't spam. */
const warnedWebhookSecretConflicts = new Set<string>();

/**
 * The user's webhook secrets from `source` (process.env by default), under both
 * names: `{ CRAFT_WH_X, MUSKEG_WH_X }` carrying the same value.
 *
 * The startup alias layer (`applyMuskegEnvAliases`) normally folds an exported
 * `MUSKEG_WH_X` into `CRAFT_WH_X` before this runs. When it did not run (tests,
 * entry points reading raw env) both spellings are still accepted here by
 * running the SAME `applyMuskegEnvAliases` on a copy of just the WH_ keys, so
 * precedence is identical: `CRAFT_WH_X` wins when both are non-empty and
 * differ, an empty `MUSKEG_WH_X` never overrides, and a warning names the
 * conflicting keys, never the values. Only `*_WH_*` keys are looked at: the
 * server token and other secrets can never come through here.
 */
function collectWebhookSecrets(source: NodeJS.ProcessEnv): Record<string, string> {
  const candidates: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    // Each prefix is checked against its own length: a bare `CRAFT_WH_` / `MUSKEG_WH_` is ignored.
    if (
      (key.startsWith(CRAFT_WH_PREFIX) && key.length > CRAFT_WH_PREFIX.length)
      || (key.startsWith(MUSKEG_WH_PREFIX) && key.length > MUSKEG_WH_PREFIX.length)
    ) {
      candidates[key] = value;
    }
  }

  const { conflicts } = applyMuskegEnvAliases(candidates);
  const warning = formatMuskegEnvConflictWarning(conflicts);
  if (warning && !warnedWebhookSecretConflicts.has(warning)) {
    warnedWebhookSecretConflicts.add(warning);
    console.warn(warning);
  }

  const secrets: Record<string, string> = {};
  for (const [key, value] of Object.entries(candidates)) {
    if (value === undefined || !key.startsWith(CRAFT_WH_PREFIX)) continue;
    secrets[key] = value;
    secrets[MUSKEG_ENV_PREFIX + key.slice(CRAFT_ENV_PREFIX.length)] = value;
  }
  return secrets;
}

/**
 * Build environment variables for webhook actions: the event's CRAFT_* / MUSKEG_*
 * variables plus the user's webhook secrets (CRAFT_WH_* and MUSKEG_WH_*, each
 * available under both names), and nothing else from process.env.
 *
 * Users set webhook secrets in their shell profile (either prefix):
 *   export MUSKEG_WH_SLACK_URL="https://hooks.slack.com/services/T.../B.../xxx"
 *   export CRAFT_WH_DISCORD_TOKEN="abc123"   # legacy name, still works
 *
 * Then reference them in automations.json with either name:
 *   "url": "${MUSKEG_WH_SLACK_URL}"
 *   "headers": { "Authorization": "Bearer ${CRAFT_WH_DISCORD_TOKEN}" }
 *
 * If both `CRAFT_WH_X` and `MUSKEG_WH_X` are set to different values, `CRAFT_WH_X`
 * wins (see collectWebhookSecrets).
 *
 * @param processEnv environment to read secrets from; process.env unless a test passes one
 */
export function buildWebhookEnv(
  event: AutomationEvent,
  payload: BaseEventPayload,
  processEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env = buildBaseEventEnv(event, payload);
  Object.assign(env, collectWebhookSecrets(processEnv));
  return env;
}

/**
 * Env vars that are not CRAFT_* but that script runtimes cannot function
 * without. Paths and OS plumbing only — never credentials.
 * - HOME/USERPROFILE: bun/uv cache + python interpreter installs
 * - SYSTEMROOT/WINDIR/SYSTEMDRIVE/COMSPEC/PATHEXT/TEMP/TMP: Windows can't
 *   spawn or do DNS/socket work without these
 */
const SCRIPT_ENV_PLATFORM_ESSENTIALS = process.platform === 'win32'
  ? ['USERPROFILE', 'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'COMSPEC', 'PATHEXT', 'TEMP', 'TMP']
  : ['HOME'];

export interface ScriptEnvOptions {
  /** Workspace root, exposed as CRAFT_WORKSPACE_PATH and MUSKEG_WORKSPACE_PATH */
  workspaceRootPath: string;
  /** Page slug when the script refreshes a page (adds CRAFT_PAGE_* and MUSKEG_PAGE_* vars) */
  page?: string;
}

/**
 * Platform essentials plus every CRAFT_* var from process.env (see buildScriptEnv),
 * and the user's webhook secrets under both prefixes (CRAFT_WH_* / MUSKEG_WH_*).
 * Other pass-through CRAFT_* vars (CRAFT_BUN, CRAFT_UV, ...) keep their CRAFT_ name only.
 */
function applyPlatformAndCraftEnv(env: Record<string, string>): void {
  for (const key of SCRIPT_ENV_PLATFORM_ESSENTIALS) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }

  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith('CRAFT_') && value !== undefined && !SERVER_SECRET_KEYS.has(key)) {
      env[key] = value;
    }
  }

  // Webhook secrets exported as MUSKEG_WH_* (alias layer not run) or both; CRAFT_WH_* wins.
  Object.assign(env, collectWebhookSecrets(process.env));
}

function applyWorkspaceAndPageEnv(env: Record<string, string>, options: ScriptEnvOptions): void {
  env.CRAFT_WORKSPACE_PATH = options.workspaceRootPath;
  env.MUSKEG_WORKSPACE_PATH = options.workspaceRootPath;

  if (options.page) {
    const pageDir = join(options.workspaceRootPath, 'pages', options.page);
    env.CRAFT_PAGE_SLUG = options.page;
    env.CRAFT_PAGE_DIR = pageDir;
    env.CRAFT_PAGE_DATA_DIR = join(pageDir, 'data');
    env.MUSKEG_PAGE_SLUG = options.page;
    env.MUSKEG_PAGE_DIR = pageDir;
    env.MUSKEG_PAGE_DATA_DIR = join(pageDir, 'data');
  }
}

/**
 * Event-independent script env: the CRAFT_*-only base without any automation
 * event context. Used by callers that run a script outside the automations
 * pipeline (e.g. a page action a user triggers by hand) — there is no event to
 * describe, so injecting a synthetic CRAFT_EVENT would be a lie.
 *
 * See buildScriptEnv for the full contract; this is that minus buildBaseEventEnv.
 */
export function buildBaseScriptEnv(options: ScriptEnvOptions): Record<string, string> {
  const env: Record<string, string> = {};
  applyPlatformAndCraftEnv(env);
  applyWorkspaceAndPageEnv(env, options);
  return env;
}

/**
 * Build environment variables for script actions: CRAFT_*-only by design.
 *
 * process.env is NOT spread — a script's env is exactly:
 * - every CRAFT_* var from process.env (runtime hints like CRAFT_BUN/CRAFT_UV,
 *   user-defined CRAFT_* secrets, CRAFT_CONFIG_DIR, ...)
 * - CRAFT_* event context (same base as prompts and webhooks; no shell
 *   escaping — values are argv/env payloads, never interpreted by a shell)
 * - CRAFT_WORKSPACE_PATH and, for page refreshes, CRAFT_PAGE_SLUG /
 *   CRAFT_PAGE_DIR / CRAFT_PAGE_DATA_DIR (each also as MUSKEG_*)
 * - a documented minimal set of non-secret platform essentials (HOME etc.)
 *
 * Notably absent: PATH (runtimes are spawned by absolute path), every
 * non-CRAFT credential (ANTHROPIC_API_KEY, GITHUB_TOKEN, ...) and the Craft
 * server secrets (CRAFT_SERVER_TOKEN, CRAFT_WEBUI_PASSWORD, ... and their MUSKEG_ names).
 */
export function buildScriptEnv(
  event: AutomationEvent,
  payload: BaseEventPayload,
  options: ScriptEnvOptions,
): Record<string, string> {
  const env: Record<string, string> = {};

  applyPlatformAndCraftEnv(env);

  // Event context wins over any same-named pass-through
  Object.assign(env, buildBaseEventEnv(event, payload));

  // Webhook secrets after the event env, same order as buildWebhookEnv.
  Object.assign(env, collectWebhookSecrets(process.env));

  // Workspace/page context is applied last so an event payload can never
  // clobber CRAFT_WORKSPACE_PATH / CRAFT_PAGE_* (unchanged ordering).
  applyWorkspaceAndPageEnv(env, options);

  return env;
}
