import { atom } from 'jotai'

/**
 * Private sessions: which workspaces' Private lists are unlocked in this window. In memory only,
 * so a reload locks everything again; leaving the Private list locks it too (see AppShell).
 */
export const privateUnlockedWorkspacesAtom = atom<ReadonlySet<string>>(new Set<string>())

/** The PIN prompt: open with the workspace to unlock and what to do once it is unlocked. */
export interface PrivatePinPrompt {
  workspaceId: string
  onUnlocked?: () => void
}

export const privatePinPromptAtom = atom<PrivatePinPrompt | null>(null)

/** Workspaces with Private sessions turned on (kept current by AppShell from workspace settings). */
export const privateEnabledWorkspacesAtom = atom<ReadonlySet<string>>(new Set<string>())
