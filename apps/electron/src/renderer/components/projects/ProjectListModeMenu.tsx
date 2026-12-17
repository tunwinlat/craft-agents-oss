/**
 * ProjectListModeMenu: the ⋯ menu in the header of a standard-mode project's session list. Its one
 * item switches the project to orchestration mode, so the switch is reachable in place and not only
 * from Project settings. Lossless: the server keeps the orchestrator session through a switch, so
 * entering orchestration again resumes the same chat. No confirmation, as the reverse switch has none.
 */
import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { MoreHorizontal, Network } from 'lucide-react'
import { toast } from 'sonner'
import type { ProjectConfig } from '@craft-agent/shared/projects/types'
import { useProjectMode } from '@/hooks/useProjectMode'
import { HeaderIconButton } from '@/components/ui/HeaderIconButton'
import { DropdownMenu, DropdownMenuTrigger, StyledDropdownMenuContent, StyledDropdownMenuItem } from '@/components/ui/styled-dropdown'

export function ProjectListModeMenu({ project }: { project: Pick<ProjectConfig, 'slug'> }) {
  const { t } = useTranslation()
  const { busy, setMode } = useProjectMode()
  const switchMode = async () => {
    if (await setMode(project, 'orchestration')) toast.success(t('orchestrator.switch.toOrchestratorDone'))
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <HeaderIconButton icon={<MoreHorizontal className="h-4 w-4" />} aria-label={t('projectSpace.menu')} tooltip={t('projectSpace.menu')} />
      </DropdownMenuTrigger>
      <StyledDropdownMenuContent align="end" minWidth="min-w-[220px]">
        <StyledDropdownMenuItem disabled={busy} onClick={() => void switchMode()}>
          <Network className="h-3.5 w-3.5" />
          <span className="flex-1">{t('orchestrator.switch.toOrchestrator')}</span>
        </StyledDropdownMenuItem>
      </StyledDropdownMenuContent>
    </DropdownMenu>
  )
}
