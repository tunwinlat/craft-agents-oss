import type { ProjectMoveLock } from '@/lib/project-move-lock'

/** i18n key explaining why a session can't be moved to or from a project. */
export function projectMoveLockKey(lock: ProjectMoveLock): string {
  return lock === 'orchestrator' ? 'sessionMenu.projectLockedOrchestrator' : 'sessionMenu.projectLockedDelegated'
}
