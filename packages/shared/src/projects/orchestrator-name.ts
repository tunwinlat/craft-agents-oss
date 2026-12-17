/**
 * The orchestrator's fixed identity. An orchestrator is the project's main chat, so its name is
 * derived from the project, never from its first prompt: "<Project name> · Orchestrator".
 *
 * Pure helpers shared by the server (creation, load-time fix-up, title and rename guards) and the
 * renderer (display). Whether a session is the orchestrator comes from the project config
 * (`isOrchestratorSession`); nothing is persisted on the session to mark it.
 */

import type { ProjectConfig } from './types.ts';
import { isOrchestratorSession } from './orchestration-role.ts';

/** Separator and suffix of the fixed name: "Atlas · Orchestrator". */
export const ORCHESTRATOR_NAME_SEPARATOR = ' · ';
export const ORCHESTRATOR_NAME_SUFFIX = 'Orchestrator';

/** The fixed name of a project's orchestrator session. */
export function orchestratorSessionName(projectName: string): string {
  return `${projectName.trim()}${ORCHESTRATOR_NAME_SEPARATOR}${ORCHESTRATOR_NAME_SUFFIX}`;
}

type NamedProject = Pick<ProjectConfig, 'name' | 'mode' | 'orchestratorSessionId'>;

/**
 * The name the session must carry, or undefined when it is not an orchestrator in orchestration
 * mode (a normal session keeps whatever name it has, e.g. after the project goes back to standard).
 */
export function fixedOrchestratorName(
  project: NamedProject | null | undefined,
  sessionId: string | null | undefined,
): string | undefined {
  return project && isOrchestratorSession(project, sessionId) ? orchestratorSessionName(project.name) : undefined;
}

/**
 * Display name for a session: the fixed orchestrator name for an orchestrator (so a session that
 * still carries a prompt-derived name from before the fix shows correctly before the server's
 * fix-up reaches it), else the session's own name.
 */
export function orchestratorDisplayName(
  project: NamedProject | null | undefined,
  session: { id: string; name?: string | null },
): string | undefined {
  return fixedOrchestratorName(project, session.id) ?? (session.name ?? undefined);
}
