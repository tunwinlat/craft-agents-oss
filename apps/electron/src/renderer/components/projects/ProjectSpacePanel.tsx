/**
 * ProjectSpacePanel: the content of an orchestration project's space (docs/design/project-orchestration.md §5, §8).
 *
 * - Shows the orchestrator chat; a Chat | Map switch toggles the Mapped view over it.
 * - A "Sessions" drawer lists the project's other sessions on demand.
 * - A banner surfaces team/member sessions blocked on a permission prompt (they are hidden from lists).
 * - Without a live orchestrator: an empty state with "Start orchestrator".
 * - Any other session of the project opens here too (from the Map, the drawer, a link) with a
 *   "Back to orchestrator" button.
 */
import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { atom, useAtom, useAtomValue } from 'jotai'
import { ArrowLeft, Hand, ListTree, MoreHorizontal, Network, RotateCcw, Settings2 } from 'lucide-react'
import type { ProjectConfig } from '@craft-agent/shared/projects/types'
import { sessionMetaMapAtom } from '@/atoms/sessions'
import { useTeams } from '@/atoms/teams'
import { useAppShellContext } from '@/context/AppShellContext'
import { useProjectMode } from '@/hooks/useProjectMode'
import { navigate, routes } from '@/lib/navigate'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu, DropdownMenuTrigger, StyledDropdownMenuContent, StyledDropdownMenuItem,
} from '@/components/ui/styled-dropdown'
import { ChatPage } from '@/pages'
import { getSessionTitle } from '@/utils/session'
import { buildSessionDrawer, findOrchestrator, selectProjectSessions, sessionsNeedingInput } from '@/utils/project-space'
import { MappedView } from './MappedView'
import { ProjectSessionsDrawer } from './ProjectSessionsDrawer'

type SpaceView = 'chat' | 'map'
/** Chat | Map per project, for this window (not persisted: Chat is where a project opens) */
const spaceViewAtom = atom<Record<string, SpaceView>>({})

export interface ProjectSpacePanelProps {
  project: ProjectConfig
  /** The session open in the space (undefined: the orchestrator is not selected yet) */
  sessionId?: string
}

export function ProjectSpacePanel({ project, sessionId }: ProjectSpacePanelProps) {
  const { t } = useTranslation()
  const { activeWorkspaceId, pendingPermissions } = useAppShellContext()
  const metaMap = useAtomValue(sessionMetaMapAtom)
  const teams = useTeams(activeWorkspaceId)
  const { busy, startOrchestrator, startFresh } = useProjectMode()
  const [views, setViews] = useAtom(spaceViewAtom)
  const view = views[project.id] ?? 'chat'
  const setView = (next: SpaceView) => setViews(prev => ({ ...prev, [project.id]: next }))

  const orchestrator = findOrchestrator(project, metaMap)
  const orchestratorId = orchestrator?.id
  const onOrchestrator = !!orchestratorId && (!sessionId || sessionId === orchestratorId)
  const shownSessionId = sessionId ?? orchestratorId

  const [drawerOpen, setDrawerOpen] = React.useState(false)
  const drawerId = React.useId()
  const sessionsButtonRef = React.useRef<HTMLButtonElement>(null)
  const drawerCloseRef = React.useRef<HTMLButtonElement>(null)
  const chatToggleRef = React.useRef<HTMLButtonElement>(null)
  React.useEffect(() => { if (drawerOpen) drawerCloseRef.current?.focus() }, [drawerOpen])
  const closeDrawer = () => { setDrawerOpen(false); sessionsButtonRef.current?.focus() }

  const now = useMinuteClock()
  const drawerData = React.useMemo(
    () => buildSessionDrawer(selectProjectSessions(metaMap.values(), project.id, { includeArchived: true }), orchestratorId),
    [metaMap, project.id, orchestratorId],
  )

  // Hidden team/member sessions waiting on a permission prompt (not the orchestrator: its prompt is in the chat)
  const blocked = React.useMemo(
    () => sessionsNeedingInput(metaMap.values(), project.id, id => (pendingPermissions.get(id)?.length ?? 0) > 0)
      .filter(s => s.id !== orchestratorId),
    [metaMap, project.id, pendingPermissions, orchestratorId],
  )

  const open = (id: string) => {
    setDrawerOpen(false)
    navigate(routes.view.projectSpace(project.slug, id))
  }
  const toOrchestrator = (next: SpaceView) => {
    setView(next)
    if (!onOrchestrator) navigate(routes.view.projectSpace(project.slug))
  }

  const isFreshOrchestrator = !!orchestrator && !orchestrator.messageCount && !orchestrator.lastMessageRole && !orchestrator.lastFinalMessageId

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-subtle px-3 py-1.5">
        <Network aria-hidden="true" className="size-4 shrink-0 text-tertiary" />
        <h1 className="min-w-0 max-w-[40%] truncate text-copy font-medium text-foreground" title={project.name}>{project.name}</h1>

        <div role="group" aria-label={t('projectSpace.viewToggle')} className="ml-1 inline-flex rounded-md border border-subtle p-0.5">
          <SegButton ref={chatToggleRef} pressed={onOrchestrator && view === 'chat'} onClick={() => toOrchestrator('chat')} disabled={!orchestratorId}>
            {t('projectSpace.viewChat')}
          </SegButton>
          <SegButton pressed={onOrchestrator && view === 'map'} onClick={() => toOrchestrator('map')} disabled={!orchestratorId}>
            {t('projectSpace.viewMap')}
          </SegButton>
        </div>

        {!onOrchestrator && orchestratorId && (
          <Button size="sm" variant="ghost" onClick={() => navigate(routes.view.projectSpace(project.slug))}>
            <ArrowLeft aria-hidden="true" className="size-3.5" />
            {t('projectSpace.backToOrchestrator')}
          </Button>
        )}

        <div className="ml-auto flex items-center gap-1">
          <Button
            ref={sessionsButtonRef}
            size="sm"
            variant="ghost"
            aria-expanded={drawerOpen}
            aria-controls={drawerOpen ? drawerId : undefined}
            onClick={() => (drawerOpen ? closeDrawer() : setDrawerOpen(true))}
          >
            <ListTree aria-hidden="true" className="size-3.5" />
            {t('projectSpace.sessions')}
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button size="sm" variant="ghost" aria-label={t('projectSpace.menu')}>
                <MoreHorizontal aria-hidden="true" className="size-4" />
              </Button>
            </DropdownMenuTrigger>
            <StyledDropdownMenuContent align="end" minWidth="min-w-[200px]">
              <StyledDropdownMenuItem onClick={() => navigate(routes.view.projects(project.slug))}>
                <Settings2 className="h-3.5 w-3.5" />
                <span className="flex-1">{t('projectSpace.projectSettings')}</span>
              </StyledDropdownMenuItem>
              <StyledDropdownMenuItem disabled={busy} onClick={() => void startFresh(project)}>
                <RotateCcw className="h-3.5 w-3.5" />
                <span className="flex-1">{t('projectSpace.startFresh')}</span>
              </StyledDropdownMenuItem>
            </StyledDropdownMenuContent>
          </DropdownMenu>
        </div>
      </header>

      {blocked.length > 0 && (
        <div role="status" className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-subtle bg-info/10 px-3 py-1.5 text-label text-info">
          <Hand aria-hidden="true" className="size-3.5 shrink-0" />
          <span className="font-medium">{t('projectSpace.needsInputBanner', { count: blocked.length })}</span>
          {blocked.slice(0, 3).map(s => (
            <Button key={s.id} size="sm" variant="secondary" onClick={() => open(s.id)}
              aria-label={`${t('projectSpace.open')}: ${getSessionTitle(s)}`}>
              <span className="max-w-[16ch] truncate">{getSessionTitle(s)}</span>
            </Button>
          ))}
        </div>
      )}

      {orchestratorId && onOrchestrator && isFreshOrchestrator && view === 'chat' && (
        <p className="shrink-0 border-b border-subtle px-3 py-1 text-label-sm text-tertiary">{t('projectSpace.idleHint')}</p>
      )}

      <div className="flex min-h-0 flex-1">
        <div className={cn('min-h-0 min-w-0 flex-1')}>
          {!orchestratorId && !sessionId ? (
            <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
              <Network aria-hidden="true" className="size-6 text-tertiary" />
              <div className="text-copy font-medium text-foreground">{t('projectSpace.orchestratorMissing')}</div>
              <p className="max-w-sm text-label text-secondary">{t('projectSpace.orchestratorMissingDesc')}</p>
              <Button variant="primary" disabled={busy} onClick={() => void startOrchestrator(project)}>
                {t('projectSpace.startOrchestrator')}
              </Button>
            </div>
          ) : onOrchestrator && view === 'map' && orchestratorId ? (
            <MappedView
              project={project}
              orchestratorSessionId={orchestratorId}
              onOpenOrchestrator={() => setView('chat')}
              onEscape={() => chatToggleRef.current?.focus()}
            />
          ) : shownSessionId ? (
            <ChatPage key={shownSessionId} sessionId={shownSessionId} />
          ) : null}
        </div>
        {drawerOpen && (
          <ProjectSessionsDrawer
            id={drawerId}
            data={drawerData}
            teams={teams}
            now={now}
            onOpenSession={open}
            onClose={closeDrawer}
            closeRef={drawerCloseRef}
          />
        )}
      </div>
    </div>
  )
}

const SegButton = React.forwardRef<HTMLButtonElement, {
  pressed: boolean; disabled?: boolean; onClick: () => void; children: React.ReactNode
}>(function SegButton({ pressed, disabled, onClick, children }, ref) {
  return (
    <button
      ref={ref}
      type="button"
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'min-h-6 rounded px-2.5 text-label font-medium focus-visible:outline focus-visible:outline-2',
        pressed ? 'bg-fill-hover text-foreground' : 'text-tertiary hover:text-foreground',
        disabled && 'opacity-50',
      )}
    >
      {children}
    </button>
  )
})

function useMinuteClock(): number {
  const [now, setNow] = React.useState(() => Date.now())
  React.useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60_000)
    return () => clearInterval(timer)
  }, [])
  return now
}
