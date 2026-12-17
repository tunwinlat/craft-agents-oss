/**
 * Which sessions can't be moved into or out of a project from the menus (docs/design, UX P6):
 * an orchestration project's orchestrator, and team/member sessions it delegated (their parent is
 * in the same project). They belong to the project's orchestration; change the project mode
 * instead. The server refuses such moves too; this only explains it before the click.
 * Pure: unit-tested in __tests__/project-move-lock.test.ts.
 */
import type { SessionMeta } from '@/atoms/sessions'

export type ProjectMoveLock = 'orchestrator' | 'delegated'

interface ProjectRef {
  id: string
  mode?: 'standard' | 'orchestration'
  orchestratorSessionId?: string
}

export function projectMoveLock(
  session: Pick<SessionMeta, 'id' | 'projectId' | 'parentSessionId' | 'delegation'> | undefined,
  projects: readonly ProjectRef[],
  metaById: ReadonlyMap<string, Pick<SessionMeta, 'projectId'>>,
): ProjectMoveLock | null {
  if (!session?.projectId) return null
  const project = projects.find(p => p.id === session.projectId)
  if (project && project.mode === 'orchestration' && project.orchestratorSessionId === session.id) return 'orchestrator'
  if (session.delegation && session.parentSessionId) {
    const parent = metaById.get(session.parentSessionId)
    if (parent && parent.projectId === session.projectId) return 'delegated'
  }
  return null
}

/** The first lock among several selected sessions (any locked one blocks a batch move), or null. */
export function selectionMoveLock(
  sessions: ReadonlyArray<Pick<SessionMeta, 'id' | 'projectId' | 'parentSessionId' | 'delegation'>>,
  projects: readonly ProjectRef[],
  metaById: ReadonlyMap<string, Pick<SessionMeta, 'projectId'>>,
): ProjectMoveLock | null {
  for (const s of sessions) {
    const lock = projectMoveLock(s, projects, metaById)
    if (lock) return lock
  }
  return null
}

/** Project choices for "Move to project": archived projects are left out, unless it is the current one (keeps its check mark). */
export function selectableProjects<P extends { id: string; archived?: boolean }>(
  projects: readonly P[],
  activeProjectId: string | null | undefined,
): P[] {
  return projects.filter(p => !p.archived || p.id === activeProjectId)
}
