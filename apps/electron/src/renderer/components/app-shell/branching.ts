import { isOrchestratorSession } from '@craft-agent/shared/projects/orchestration-role'

export function resolveBranchNewPanelOption(options?: { newPanel?: boolean }): boolean {
  return options?.newPanel ?? true
}

interface BranchProjectRef {
  mode?: 'standard' | 'orchestration'
  orchestratorSessionId?: string
}

/**
 * Whether the per-message Branch action is offered for a session. Needs the backend to support it
 * and the session must not be the orchestrator of an orchestration-mode project: it owns the
 * project ledger and delegations, so a branch would be a fake orchestrator. Derived from the
 * projects list (not the session DTO) so it holds before the DTO refreshes after a mode switch.
 */
export function canBranchSession(
  session: { id: string; supportsBranching?: boolean } | null | undefined,
  projects: readonly BranchProjectRef[],
): boolean {
  if (!session?.supportsBranching) return false
  return !projects.some(p => isOrchestratorSession({ mode: p.mode ?? 'standard', orchestratorSessionId: p.orchestratorSessionId }, session.id))
}
