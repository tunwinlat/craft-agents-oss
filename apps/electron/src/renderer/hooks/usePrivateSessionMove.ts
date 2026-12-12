import { useCallback } from 'react'
import { useAtomValue } from 'jotai'
import { toast } from 'sonner'
import { privateEnabledWorkspacesAtom } from '@/atoms/private-sessions'

/**
 * "Move to Private" / "Move out of Private" for a session's menu. Moving in is offered only when
 * the workspace has Private sessions on; neither direction asks for the PIN.
 */
export function usePrivateSessionMove(item: { id: string; workspaceId?: string; isPrivate?: boolean }) {
  const enabled = useAtomValue(privateEnabledWorkspacesAtom)
  const isPrivate = item.isPrivate === true
  const canMove = isPrivate || (!!item.workspaceId && enabled.has(item.workspaceId))

  const move = useCallback(async () => {
    const next = !isPrivate
    try {
      await window.electronAPI.sessionCommand(item.id, { type: 'setPrivate', isPrivate: next })
      toast.success(next ? 'Moved to Private' : 'Moved out of Private')
    } catch (error) {
      toast.error(next ? 'Could not move to Private' : 'Could not move out of Private', {
        description: error instanceof Error ? error.message : String(error),
      })
    }
  }, [item.id, isPrivate])

  return { canMove, isPrivate, move }
}
