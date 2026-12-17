/**
 * MappedView: the project map of an orchestration project — orchestrator → teams → members, with
 * each node's state, current task and recent tasks (docs/design/project-orchestration.md §8).
 *
 * - Derived client-side from session metas (`buildMappedTree`); teams idle for 24h drop out
 *   (`filterInactiveTeams`, re-evaluated every minute; "Show N inactive teams" brings them back).
 * - Plain CSS flex tree, no graph library: horizontal by default, vertical on narrow panes, a user
 *   choice remembered per project.
 * - ARIA tree: role=tree/treeitem, one tab stop (roving), arrow keys / Home / End / Enter, a polite
 *   live region for state changes and an alert region for failures.
 * - Child-authored text (titles, summaries) is rendered as plain React text, never as markdown/HTML.
 */
import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { useAtomValue } from 'jotai'
import { AlertTriangle, Circle, CircleSlash, Flag, Hand, Network, Rows3, Columns3 } from 'lucide-react'
import { Spinner } from '@craft-agent/ui'
import type { ProjectConfig } from '@craft-agent/shared/projects/types'
import { sessionMetaMapAtom } from '@/atoms/sessions'
import { useTeams } from '@/atoms/teams'
import { useAppShellContext } from '@/context/AppShellContext'
import { navigate, routes } from '@/lib/navigate'
import * as storage from '@/lib/local-storage'
import { cn } from '@/lib/utils'
import { formatAge } from '../teams/chat/team-chat-helpers'
import {
  buildMappedTree, filterInactiveTeams, snapshotStates, stateChanges,
  type MappedNode, type MappedNodeState, type MappedTask, type MappedTeamNode, type MappedTree,
} from './mapped-tree'
import { mappedTreeItems, treeKeyNav } from './tree-keynav'

export type MappedOrientation = 'horizontal' | 'vertical'

/** Below this container width the tree is always vertical (reflow); above it, horizontal unless the user chose otherwise. */
export const MAPPED_VERTICAL_BELOW_PX = 700

const STATE_KEY: Record<MappedNodeState, string> = {
  'needs-input': 'mappedView.state.needsInput',
  working: 'mappedView.state.working',
  failed: 'mappedView.state.failed',
  'needs-review': 'mappedView.state.needsReview',
  stopped: 'mappedView.state.stopped',
  idle: 'mappedView.state.idle',
}

const STATE_TONE: Record<MappedNodeState, string> = {
  'needs-input': 'text-info',
  working: 'text-accent',
  failed: 'text-destructive',
  'needs-review': 'text-info',
  stopped: 'text-tertiary',
  idle: 'text-tertiary',
}

function StateGlyph({ state }: { state: MappedNodeState }) {
  switch (state) {
    // The spinner announces itself as a status; the state text next to it already says "Working"
    case 'working': return <span aria-hidden="true" className="inline-flex"><Spinner className="size-3 motion-reduce:animate-none" /></span>
    case 'needs-input': return <Hand aria-hidden="true" className="size-3" />
    case 'needs-review': return <Flag aria-hidden="true" className="size-3" />
    case 'failed': return <AlertTriangle aria-hidden="true" className="size-3" />
    case 'stopped': return <CircleSlash aria-hidden="true" className="size-3" />
    default: return <Circle aria-hidden="true" className="size-3" />
  }
}

/** Icon + text, never colour alone. */
function StateChip({ state, label }: { state: MappedNodeState; label: string }) {
  return (
    <span className={cn('inline-flex shrink-0 items-center gap-1 text-label-sm font-medium', STATE_TONE[state])}>
      <StateGlyph state={state} />
      <span>{label}</span>
    </span>
  )
}

function useNow(intervalMs: number): number {
  const [now, setNow] = React.useState(() => Date.now())
  React.useEffect(() => {
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), intervalMs)
    return () => clearInterval(timer)
  }, [intervalMs])
  return now
}

function useContainerWidth(ref: React.RefObject<HTMLElement | null>): number {
  const [width, setWidth] = React.useState(Number.POSITIVE_INFINITY)
  React.useEffect(() => {
    const el = ref.current
    if (!el || typeof ResizeObserver === 'undefined') return
    setWidth(el.clientWidth || Number.POSITIVE_INFINITY)
    const observer = new ResizeObserver(entries => {
      const w = entries[0]?.contentRect.width
      if (w !== undefined) setWidth(w)
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [ref])
  return width
}

// ── Presentational tree ──────────────────────────────────────────────────────

export interface MappedTreeViewProps {
  tree: MappedTree
  visibleTeams: MappedTeamNode[]
  hiddenTeams: MappedTeamNode[]
  showInactive: boolean
  onShowInactiveChange: (show: boolean) => void
  orientation: MappedOrientation
  /** The orientation toggle is hidden when the pane is too narrow for horizontal */
  canToggleOrientation: boolean
  onOrientationChange: (next: MappedOrientation) => void
  now: number
  onOpenSession: (sessionId: string) => void
  /** Escape inside the tree: return focus to the Chat/Map toggle */
  onEscape?: () => void
  /** Polite live-region text (state changes) and assertive text (failures) */
  announcement?: string
  alert?: string
}

export function MappedTreeView(props: MappedTreeViewProps) {
  const { tree, visibleTeams, hiddenTeams, showInactive, orientation, now, onOpenSession } = props
  const { t } = useTranslation()
  const horizontal = orientation === 'horizontal'
  const shownTeams = React.useMemo(
    () => (showInactive ? [...visibleTeams, ...hiddenTeams] : visibleTeams),
    [showInactive, visibleTeams, hiddenTeams],
  )
  const hiddenKeys = React.useMemo(() => new Set(hiddenTeams.map(h => h.key)), [hiddenTeams])

  const items = React.useMemo(() => mappedTreeItems(shownTeams), [shownTeams])
  const [focusKey, setFocusKey] = React.useState('orchestrator')
  const refs = React.useRef(new Map<string, HTMLElement>())
  const activeKey = items.some(i => i.key === focusKey) ? focusKey : 'orchestrator'

  const sessionIdOf = (key: string): string | undefined => {
    if (key === 'orchestrator') return tree.orchestrator.sessionId
    const [kind, teamKey, memberKey] = key.split(':') as [string, string, string | undefined]
    const team = shownTeams.find(x => x.key === teamKey)
    if (kind === 'team') return team?.latestSessionId
    return team?.members.find(m => m.key === memberKey)?.latestSessionId
  }

  const onKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    // Only the treeitem itself reacts; its task buttons keep native Enter/Space behaviour
    if (!(event.target instanceof HTMLElement) || event.target.getAttribute('role') !== 'treeitem') return
    const result = treeKeyNav(items, event.target.dataset.key, event.key)
    if (result.type === 'none') return
    event.preventDefault()
    if (result.type === 'focus') {
      setFocusKey(result.key)
      refs.current.get(result.key)?.focus()
    } else if (result.type === 'activate') {
      const id = sessionIdOf(result.key)
      if (id) onOpenSession(id)
    } else {
      props.onEscape?.()
    }
  }

  const register = (key: string) => (el: HTMLElement | null) => {
    if (el) refs.current.set(key, el)
    else refs.current.delete(key)
  }

  const attention = tree.orchestrator.needsReview + tree.orchestrator.failed + tree.orchestrator.needsInput
  const orchestratorLabel = tree.orchestrator.name || t('mappedView.orchestrator')

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-2 px-4 py-2">
        <h2 className="min-w-0 flex-1 truncate text-copy font-medium text-foreground">{t('mappedView.title')}</h2>
        {props.canToggleOrientation && (
          <button
            type="button"
            className="inline-flex size-7 items-center justify-center rounded-md text-tertiary hover:bg-fill-hover hover:text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2"
            onClick={() => props.onOrientationChange(horizontal ? 'vertical' : 'horizontal')}
            aria-label={t(horizontal ? 'mappedView.layoutVertical' : 'mappedView.layoutHorizontal')}
            title={t(horizontal ? 'mappedView.layoutVertical' : 'mappedView.layoutHorizontal')}
          >
            {horizontal ? <Rows3 aria-hidden="true" className="size-4" /> : <Columns3 aria-hidden="true" className="size-4" />}
          </button>
        )}
      </div>

      <div className="min-h-0 flex-1 overflow-auto px-4 pb-4">
        <ul
          role="tree"
          aria-label={t('mappedView.treeLabel')}
          aria-orientation={horizontal ? 'horizontal' : 'vertical'}
          className="m-0 list-none p-0"
          onKeyDown={onKeyDown}
        >
          <li role="none" className={cn('flex gap-6', horizontal ? 'flex-row items-start' : 'flex-col')}>
            <div
              ref={register('orchestrator')}
              role="treeitem"
              data-key="orchestrator"
              aria-level={1}
              aria-expanded={shownTeams.length > 0}
              aria-owns="mapped-teams"
              aria-label={`${orchestratorLabel}, ${t(STATE_KEY[tree.orchestrator.state])}`}
              tabIndex={activeKey === 'orchestrator' ? 0 : -1}
              onFocus={() => setFocusKey('orchestrator')}
              onClick={() => onOpenSession(tree.orchestrator.sessionId)}
              className={cn(nodeCard, 'w-64 shrink-0')}
            >
              <div className="flex items-center gap-2">
                <Network aria-hidden="true" className="size-4 shrink-0 text-tertiary" />
                <span className="min-w-0 flex-1 truncate font-medium text-foreground">{orchestratorLabel}</span>
                <StateChip state={tree.orchestrator.state} label={t(STATE_KEY[tree.orchestrator.state])} />
              </div>
              <p className="mt-1 text-label-sm text-tertiary">
                {t('mappedView.summary', { working: tree.orchestrator.teamsWorking, attention })}
              </p>
            </div>

            <ul
              id="mapped-teams"
              role="group"
              className={cn('m-0 flex list-none gap-3 p-0', horizontal ? 'flex-col border-l border-subtle pl-6' : 'ml-4 flex-col border-l border-subtle pl-4')}
            >
              {shownTeams.length === 0 && (
                <li role="none" className="max-w-sm text-label text-tertiary">{t('mappedView.noTeams')}</li>
              )}
              {shownTeams.map(team => (
                <TeamBranch
                  key={team.key}
                  team={team}
                  dimmed={hiddenKeys.has(team.key)}
                  horizontal={horizontal}
                  now={now}
                  activeKey={activeKey}
                  register={register}
                  onFocusKey={setFocusKey}
                  onOpenSession={onOpenSession}
                />
              ))}
            </ul>
          </li>
        </ul>

        {hiddenTeams.length > 0 && (
          <div className="mt-4 flex flex-wrap items-center gap-2 text-label-sm text-tertiary">
            <button
              type="button"
              className="rounded-md px-2 py-1 text-secondary hover:bg-fill-hover hover:text-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2"
              aria-pressed={showInactive}
              onClick={() => props.onShowInactiveChange(!showInactive)}
            >
              {showInactive ? t('mappedView.hideInactive') : t('mappedView.showInactive', { count: hiddenTeams.length })}
            </button>
            <span>{t('mappedView.inactiveNote')}</span>
          </div>
        )}
      </div>

      <div role="status" aria-live="polite" className="sr-only">{props.announcement}</div>
      <div role="alert" className="sr-only">{props.alert}</div>
    </div>
  )
}

const nodeCard = cn(
  'cursor-pointer rounded-lg border border-subtle bg-background p-3 text-label shadow-minimal',
  'hover:bg-fill-hover focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2',
)

function TeamBranch(props: {
  team: MappedTeamNode
  dimmed: boolean
  horizontal: boolean
  now: number
  activeKey: string
  register: (key: string) => (el: HTMLElement | null) => void
  onFocusKey: (key: string) => void
  onOpenSession: (id: string) => void
}) {
  const { team, horizontal } = props
  const { t } = useTranslation()
  const key = `team:${team.key}`
  const groupId = `mapped-members-${team.key || 'direct'}`
  const name = team.unassigned ? t('mappedView.unassignedTeam') : team.name
  return (
    <li role="none" className={cn('flex gap-4', horizontal ? 'flex-row items-start' : 'flex-col', props.dimmed && 'opacity-60')}>
      <NodeCard
        node={team}
        displayName={name}
        accessibleLabel={t('mappedView.teamLabel', { name })}
        treeKey={key}
        level={2}
        ownsId={team.members.length > 0 ? groupId : undefined}
        active={props.activeKey === key}
        now={props.now}
        register={props.register(key)}
        onFocusKey={props.onFocusKey}
        onOpenSession={props.onOpenSession}
      />
      {team.members.length > 0 && (
        <ul
          id={groupId}
          role="group"
          className={cn('m-0 flex list-none flex-col gap-2 p-0', horizontal ? 'border-l border-subtle pl-4' : 'ml-4 border-l border-subtle pl-4')}
        >
          {team.members.map(member => {
            const mkey = `member:${team.key}:${member.key}`
            return (
              <li role="none" key={member.key}>
                <NodeCard
                  node={member}
                  displayName={member.name}
                  accessibleLabel={t('mappedView.memberOf', { name: member.name, team: name })}
                  treeKey={mkey}
                  level={3}
                  active={props.activeKey === mkey}
                  now={props.now}
                  register={props.register(mkey)}
                  onFocusKey={props.onFocusKey}
                  onOpenSession={props.onOpenSession}
                />
              </li>
            )
          })}
        </ul>
      )}
    </li>
  )
}

function NodeCard(props: {
  node: MappedNode
  displayName: string
  accessibleLabel: string
  treeKey: string
  level: number
  ownsId?: string
  active: boolean
  now: number
  register: (el: HTMLElement | null) => void
  onFocusKey: (key: string) => void
  onOpenSession: (id: string) => void
}) {
  const { node, now } = props
  const { t } = useTranslation()
  const stateLabel = t(STATE_KEY[node.state])
  const ageMs = now - node.lastActiveAt
  const age = node.lastActiveAt === 0 ? null : formatAge(ageMs)
  const time = node.lastActiveAt === 0
    ? t('mappedView.neverActive')
    : age ? t('teams.activity.ago', '{{age}} ago', { age }) : t('teams.activity.justNow', 'just now')
  const label = node.currentTask
    ? t('mappedView.nodeLabelTask', { label: props.accessibleLabel, state: stateLabel, task: node.currentTaskFull ?? node.currentTask, time })
    : t('mappedView.nodeLabel', { label: props.accessibleLabel, state: stateLabel, time })

  return (
    <div
      ref={props.register}
      role="treeitem"
      data-key={props.treeKey}
      aria-level={props.level}
      aria-expanded={props.ownsId ? true : undefined}
      aria-owns={props.ownsId}
      aria-label={label}
      tabIndex={props.active ? 0 : -1}
      onFocus={() => props.onFocusKey(props.treeKey)}
      onClick={() => node.latestSessionId && props.onOpenSession(node.latestSessionId)}
      className={cn(nodeCard, 'w-64 shrink-0')}
    >
      <div className="flex items-start gap-2">
        {node.icon && <span aria-hidden="true" className="shrink-0 text-label">{node.icon}</span>}
        <div className="min-w-0 flex-1">
          <div className="truncate font-medium text-foreground" title={props.displayName}>{props.displayName}</div>
          {node.role && <div className="truncate text-label-sm text-tertiary" title={node.role}>{node.role}</div>}
        </div>
        <StateChip state={node.state} label={stateLabel} />
      </div>

      {/* Plain text only: this string is authored by another agent */}
      {node.currentTask ? (
        <p className={cn('mt-1.5 truncate text-label-sm', node.state === 'failed' ? 'text-destructive' : 'text-secondary')} title={node.currentTaskFull}>
          {node.currentTask}
        </p>
      ) : (
        <p className="mt-1.5 truncate text-label-sm text-tertiary">
          {node.lastActiveAt === 0 ? time : t('mappedView.idleSince', { time })}
        </p>
      )}

      {node.recent.length > 0 && (
        <div className="mt-2 border-t border-subtle pt-1.5">
          <div className="text-label-sm text-tertiary">{t('mappedView.recentTasks')}</div>
          <ul className="m-0 list-none p-0">
            {node.recent.map(task => (
              <RecentTaskRow key={task.sessionId} task={task} now={now} tabbable={props.active} onOpen={props.onOpenSession} />
            ))}
          </ul>
          {node.moreTasks > 0 && <div className="mt-0.5 text-label-sm text-tertiary">{t('mappedView.moreTasks', { count: node.moreTasks })}</div>}
        </div>
      )}
    </div>
  )
}

function RecentTaskRow({ task, now, tabbable, onOpen }: { task: MappedTask; now: number; tabbable: boolean; onOpen: (id: string) => void }) {
  const { t } = useTranslation()
  const age = formatAge(now - task.at)
  return (
    <li>
      <button
        type="button"
        // Part of the active node's tab stop only, so the tree stays one tab stop overall
        tabIndex={tabbable ? 0 : -1}
        className="flex w-full min-w-0 items-center gap-1.5 rounded px-1 py-0.5 text-left text-label-sm text-secondary hover:bg-fill-hover hover:text-foreground focus-visible:outline focus-visible:outline-2"
        onClick={(e) => { e.stopPropagation(); onOpen(task.sessionId) }}
        aria-label={`${task.title}, ${t(STATE_KEY[task.state])}`}
      >
        <span className={cn('shrink-0', STATE_TONE[task.state])}><StateGlyph state={task.state} /></span>
        <span className="min-w-0 flex-1 truncate" title={task.title}>{task.title}</span>
        <span className="shrink-0 tabular-nums text-tertiary">{age ?? t('teams.activity.justNow', 'just now')}</span>
      </button>
    </li>
  )
}

// ── Container ────────────────────────────────────────────────────────────────

export interface MappedViewProps {
  project: ProjectConfig
  orchestratorSessionId: string
  /** Open the orchestrator chat (the parent switches back to Chat) */
  onOpenOrchestrator: () => void
  onEscape?: () => void
}

export function MappedView({ project, orchestratorSessionId, onOpenOrchestrator, onEscape }: MappedViewProps) {
  const { activeWorkspaceId, pendingPermissions } = useAppShellContext()
  const metaMap = useAtomValue(sessionMetaMapAtom)
  const teams = useTeams(activeWorkspaceId)
  const now = useNow(60_000)
  const rootRef = React.useRef<HTMLDivElement>(null)
  const width = useContainerWidth(rootRef)

  const hasPendingPrompt = React.useCallback((id: string) => (pendingPermissions.get(id)?.length ?? 0) > 0, [pendingPermissions])
  const orchestrator = metaMap.get(orchestratorSessionId)

  const tree = React.useMemo(
    () => (orchestrator ? buildMappedTree({ orchestrator, sessions: metaMap.values(), teams, hasPendingPrompt }) : null),
    [orchestrator, metaMap, teams, hasPendingPrompt],
  )
  const split = React.useMemo(() => (tree ? filterInactiveTeams(tree, now) : { visible: [], hidden: [] }), [tree, now])
  const [showInactive, setShowInactive] = React.useState(false)

  // Orientation: the user's choice (per project) wins, except that a narrow pane reflows to vertical
  const [stored, setStored] = React.useState<MappedOrientation | null>(
    () => storage.get<MappedOrientation | null>(storage.KEYS.mappedViewOrientation, null, project.id),
  )
  const narrow = width < MAPPED_VERTICAL_BELOW_PX
  const orientation: MappedOrientation = narrow ? 'vertical' : (stored ?? 'horizontal')
  const onOrientationChange = (next: MappedOrientation) => {
    setStored(next)
    storage.set(storage.KEYS.mappedViewOrientation, next, project.id)
  }

  // Live regions: announce state changes (batched), failures assertively. Not on first render.
  const prevSnapshot = React.useRef<ReturnType<typeof snapshotStates> | undefined>(undefined)
  const [announcement, setAnnouncement] = React.useState('')
  const [alert, setAlert] = React.useState('')
  const { t } = useTranslation()
  React.useEffect(() => {
    if (!tree) return
    const next = snapshotStates(tree.teams)
    const changes = stateChanges(prevSnapshot.current, next)
    prevSnapshot.current = next
    if (changes.length === 0) return
    const text = (c: { name: string; state: MappedNodeState }) => t('mappedView.announce', { name: c.name, state: t(STATE_KEY[c.state]) })
    setAnnouncement(changes.filter(c => c.state !== 'failed').slice(0, 3).map(text).join('. '))
    setAlert(changes.filter(c => c.state === 'failed').map(text).join('. '))
  }, [tree, t])

  const open = (sessionId: string) => {
    if (sessionId === orchestratorSessionId) onOpenOrchestrator()
    else navigate(routes.view.projectSpace(project.slug, sessionId))
  }

  return (
    <div ref={rootRef} className="h-full min-h-0">
      {tree ? (
        <MappedTreeView
          tree={tree}
          visibleTeams={split.visible}
          hiddenTeams={split.hidden}
          showInactive={showInactive}
          onShowInactiveChange={setShowInactive}
          orientation={orientation}
          canToggleOrientation={!narrow}
          onOrientationChange={onOrientationChange}
          now={now}
          onOpenSession={open}
          onEscape={onEscape}
          announcement={announcement}
          alert={alert}
        />
      ) : (
        <div className="p-4 text-label text-tertiary">{t('mappedView.error')}</div>
      )}
    </div>
  )
}
