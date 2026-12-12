/**
 * The session-list badge of a session acting as a team profile: the profile's icon and name
 * (tooltip: role · team).
 */
import { useTranslation } from 'react-i18next'
import { Users } from 'lucide-react'
import type { SessionTeamBinding } from '@craft-agent/shared/teams/types'
import { EntityListBadge } from '@/components/ui/entity-list-badge'
import { teamBadgeInfo } from './team-chat-helpers'
import { useTeamsCached } from './use-teams-cached'

export function TeamRoleBadge({ workspaceId, binding }: { workspaceId: string; binding: SessionTeamBinding }) {
  const { t } = useTranslation()
  const teams = useTeamsCached(workspaceId)
  const info = teamBadgeInfo(teams, binding)
  const tooltip = info.role
    ? t('teams.badge.tooltipWithRole', '{{name}} — {{role}} · {{team}}', { name: info.label, role: info.role, team: info.teamName })
    : t('teams.badge.tooltip', '{{name}} · {{team}}', { name: info.label, team: info.teamName })
  return (
    <EntityListBadge variant="text" colorClass="bg-fill-hover text-secondary" tooltip={tooltip}>
      <span className="inline-flex max-w-[120px] items-center gap-1">
        {info.icon
          ? <span aria-hidden="true" className="shrink-0 leading-none">{info.icon}</span>
          : <Users aria-hidden="true" className="size-3 shrink-0" />}
        <span className="truncate">{info.label}</span>
      </span>
    </EntityListBadge>
  )
}
