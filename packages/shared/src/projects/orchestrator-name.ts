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

/** The name an orchestrator was created with before the fixed name: "<Project> orchestrator". */
export function legacyOrchestratorSessionName(projectName: string): string {
  return `${projectName.trim()} orchestrator`;
}

/**
 * Whether the fixed name may replace the session's stored name. Only a name the app gave (or none)
 * is replaced; a name the user chose is never overwritten:
 *  - empty
 *  - equal to `autoTitle`, the last title the app derived from the prompt (runtime only: it is not
 *    stored, so it is unknown for a session loaded from disk)
 *  - the legacy creation name "<Project> orchestrator" (case-insensitive)
 *  - a previous fixed name "<OldProject> · Orchestrator", when `previousProjectName` is given (a rename)
 */
export function isReplaceableOrchestratorName(
  session: { name?: string | null; autoTitle?: string | null },
  projectName: string,
  previousProjectName?: string,
): boolean {
  const name = session.name?.trim();
  if (!name) return true;
  if (session.autoTitle && name === session.autoTitle.trim()) return true;
  const lower = name.toLowerCase();
  if (lower === legacyOrchestratorSessionName(projectName).toLowerCase()) return true;
  if (previousProjectName !== undefined) {
    if (name === orchestratorSessionName(previousProjectName)) return true;
    if (lower === legacyOrchestratorSessionName(previousProjectName).toLowerCase()) return true;
  }
  return false;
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
