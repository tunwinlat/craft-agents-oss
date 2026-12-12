/**
 * TeamActivityStrip — the work a session delegated through the team tools, shown between the chat
 * header and the messages: each delegated session (and, nested, the work it delegated in turn) with
 * its profile, team, title, status, time and result, plus Open / Message / Stop actions.
 *
 * Collapsible: the header line summarises ("3 running · 2 done"); with more than a few rows the strip
 * starts collapsed. Hidden when the session delegated nothing. Every action is a visible button
 * (touch-friendly, nothing hover-only).
 */
import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { useAtomValue } from 'jotai'
import { selectAtom } from 'jotai/utils'
import { AlertCircle, ArrowUpRight, Check, ChevronRight, CircleDashed, CircleSlash, MessageSquare, Send, Square, Users, X } from 'lucide-react'
import { toast } from 'sonner'
import { Spinner } from '@craft-agent/ui'
import type { AgentTeam } from '@craft-agent/shared/teams/types'
import { sessionMetaMapAtom } from '@/atoms/sessions'
import { useTeams } from '@/atoms/teams'
import { useAppShellContext } from '@/context/AppShellContext'
import { navigate, routes } from '@/lib/navigate'
import { cn } from '@/lib/utils'
import {
  buildDelegationRows,
  canStopDelegation,
  countDelegations,
  delegationDisplayStatus,
  formatAge,
  formatDuration,
  sameDelegationRows,
  STRIP_EXPANDED_MAX_ROWS,
  summaryParts,
  teamBadgeInfo,
  type DelegationCounts,
  type DelegationDisplayStatus,
  type DelegationRow,
} from './team-chat-helpers'

export interface TeamActivityStripProps {
  sessionId: string
  workspaceId?: string
}

/** Re-renders only when a delegated session's shown fields change, not on every streamed delta. */
function useDelegationRows(sessionId: string): DelegationRow[] {
  const rowsAtom = React.useMemo(
    () => selectAtom(sessionMetaMapAtom, map => buildDelegationRows(sessionId, map.values()), sameDelegationRows),
    [sessionId],
  )
  return useAtomValue(rowsAtom)
}

/** Current time, ticking every second while `active`. */
function useNow(active: boolean): number {
  const [now, setNow] = React.useState(() => Date.now())
  React.useEffect(() => {
    if (!active) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [active])
  return now
}

export function TeamActivityStrip({ sessionId, workspaceId }: TeamActivityStripProps) {
  const { t } = useTranslation()
  const rows = useDelegationRows(sessionId)
  const teams = useTeams(workspaceId)
  const [expandedOverride, setExpandedOverride] = React.useState<boolean | null>(null)
  React.useEffect(() => { setExpandedOverride(null) }, [sessionId])

  if (rows.length === 0) return null

  const expanded = expandedOverride ?? rows.length <= STRIP_EXPANDED_MAX_ROWS
  return (
    <TeamActivityStripBody
      rows={rows}
      expanded={expanded}
      onToggle={() => setExpandedOverride(!expanded)}
      teams={teams}
      t={t}
    />
  )
}

type T = ReturnType<typeof useTranslation>['t']

function TeamActivityStripBody({ rows, expanded, onToggle, teams, t }: {
  rows: DelegationRow[]
  expanded: boolean
  onToggle: () => void
  teams: readonly AgentTeam[]
  t: T
}) {
  const counts = countDelegations(rows)
  const now = useNow(expanded && counts.running > 0)
  const listId = React.useId()

  return (
    <section
      aria-label={t('teams.activity.title', 'Team activity')}
      className="shrink-0 border-b border-subtle"
    >
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        aria-controls={listId}
        className={cn(
          'flex w-full min-h-control in-data-compact:min-h-11 items-center gap-2 px-3 text-left text-label-sm text-secondary',
          'hover:bg-fill-hover active:bg-fill-pressed transition-[background-color] duration-micro ease-out-subtle hover:duration-instant',
        )}
      >
        <ChevronRight aria-hidden="true" className={cn('size-3.5 shrink-0 text-tertiary transition-transform duration-micro', expanded && 'rotate-90')} />
        <Users aria-hidden="true" className="size-3.5 shrink-0" />
        <span className="font-medium text-foreground">{t('teams.activity.title', 'Team activity')}</span>
        <span className="min-w-0 truncate text-tertiary">{summaryText(counts, t)}</span>
        {counts.running > 0 && <Spinner className="ml-auto text-label-sm text-accent shrink-0" />}
      </button>
      {expanded && (
        <ul id={listId} className="max-h-[40vh] overflow-y-auto px-2 pb-2">
          {rows.map(row => (
            <DelegationRowView key={row.session.id} row={row} now={now} teams={teams} t={t} />
          ))}
        </ul>
      )}
    </section>
  )
}

function summaryText(counts: DelegationCounts, t: T): string {
  return summaryParts(counts).map(({ key, count }) => {
    switch (key) {
      case 'running': return t('teams.activity.countRunning', '{{count}} running', { count })
      case 'done': return t('teams.activity.countDone', '{{count}} done', { count })
      case 'failed': return t('teams.activity.countFailed', '{{count}} failed', { count })
      case 'stopped': return t('teams.activity.countStopped', '{{count}} stopped', { count })
    }
  }).join(' · ')
}

function StatusGlyph({ status, label }: { status: DelegationDisplayStatus; label: string }) {
  const common = 'size-3.5 shrink-0'
  return (
    <span className="inline-flex shrink-0 items-center" role="img" aria-label={label} title={label}>
      {status === 'working' ? <Spinner className="text-label-sm text-accent" />
        : status === 'waiting' ? <CircleDashed aria-hidden="true" className={cn(common, 'text-accent')} />
        : status === 'delivered' ? <Check aria-hidden="true" className={cn(common, 'text-success')} />
        : status === 'failed' ? <AlertCircle aria-hidden="true" className={cn(common, 'text-destructive')} />
        : <CircleSlash aria-hidden="true" className={cn(common, 'text-tertiary')} />}
    </span>
  )
}

function statusLabel(status: DelegationDisplayStatus, t: T): string {
  switch (status) {
    case 'working': return t('teams.activity.status.working', 'Working')
    case 'waiting': return t('teams.activity.status.waiting', 'Waiting')
    case 'delivered': return t('teams.activity.status.delivered', 'Delivered')
    case 'failed': return t('teams.activity.status.failed', 'Failed')
    case 'stopped': return t('teams.activity.status.stopped', 'Stopped')
  }
}

const actionButton = cn(
  'inline-flex size-7 in-data-compact:size-9 shrink-0 items-center justify-center rounded-md text-secondary',
  'hover:bg-fill-hover hover:text-foreground active:bg-fill-pressed disabled:pointer-events-none disabled:text-disabled',
  'transition-[background-color,color] duration-micro ease-out-subtle hover:duration-instant',
)

function DelegationRowView({ row, now, teams, t }: { row: DelegationRow; now: number; teams: readonly AgentTeam[]; t: T }) {
  const { session, depth } = row
  const { delegation } = session
  const { onSendMessage } = useAppShellContext()
  const [messageOpen, setMessageOpen] = React.useState(false)
  const [draft, setDraft] = React.useState('')
  const [stopping, setStopping] = React.useState(false)
  const inputRef = React.useRef<HTMLInputElement>(null)

  const status = delegationDisplayStatus(session)
  const label = statusLabel(status, t)
  const info = session.team ? teamBadgeInfo(teams, session.team) : undefined
  const who = info?.role ? `${info.label} — ${info.role}` : info?.label
  const done = status === 'delivered' || status === 'failed' || status === 'stopped'
  const age = formatAge(now - delegation.updatedAt)
  const time = done
    ? (age ? t('teams.activity.ago', '{{age}} ago', { age }) : t('teams.activity.justNow', 'just now'))
    : formatDuration(now - delegation.startedAt)
  const timeTitle = done
    ? new Date(delegation.updatedAt).toLocaleString()
    : t('teams.activity.elapsedTitle', 'Started {{time}}', { time: new Date(delegation.startedAt).toLocaleString() })

  React.useEffect(() => { if (messageOpen) inputRef.current?.focus() }, [messageOpen])

  const open = () => navigate(routes.view.allSessions(session.id))
  const stop = async () => {
    setStopping(true)
    try {
      await window.electronAPI.cancelProcessing(session.id, false)
    } catch (error) {
      toast.error(t('teams.activity.stopFailed', 'Could not stop this session'), {
        description: error instanceof Error ? error.message : undefined,
      })
    } finally {
      setStopping(false)
    }
  }
  const send = () => {
    const text = draft.trim()
    if (!text) return
    onSendMessage(session.id, text)
    setDraft('')
    setMessageOpen(false)
    toast.success(t('teams.activity.messageSent', 'Message sent to {{name}}', { name: info?.label ?? delegation.title }))
  }

  return (
    <li className="rounded-md py-1.5 pr-1" style={{ paddingLeft: `${8 + depth * 16}px` }}>
      <div className="flex items-start gap-2">
        <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center text-label" aria-hidden="true">
          {info?.icon ?? <Users className="size-3.5 text-tertiary" />}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5 text-label-sm">
            <StatusGlyph status={status} label={label} />
            <span className="min-w-0 truncate font-medium text-foreground" title={delegation.task}>{delegation.title}</span>
            <span className="ml-auto shrink-0 tabular-nums text-tertiary" title={timeTitle}>{time}</span>
          </div>
          <div className="flex min-w-0 items-center gap-1 text-label-sm text-tertiary">
            {who && <span className="min-w-0 truncate">{who}</span>}
            {info && <span aria-hidden="true">·</span>}
            {info && <span className="shrink-0 truncate">{info.teamName}</span>}
            {!info && <span className="truncate">{label}</span>}
          </div>
          {done && delegation.summary && (
            <p className={cn('mt-0.5 line-clamp-2 text-label-sm', status === 'failed' ? 'text-destructive' : 'text-secondary')} title={delegation.summary}>
              {delegation.summary}
            </p>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          <button type="button" className={actionButton} onClick={open}
            aria-label={t('teams.activity.open', 'Open')} title={t('teams.activity.open', 'Open')}>
            <ArrowUpRight aria-hidden="true" className="size-4" />
          </button>
          <button type="button" className={cn(actionButton, messageOpen && 'bg-fill-hover text-foreground')}
            onClick={() => setMessageOpen(v => !v)} aria-expanded={messageOpen}
            aria-label={t('teams.activity.message', 'Message')} title={t('teams.activity.message', 'Message')}>
            <MessageSquare aria-hidden="true" className="size-4" />
          </button>
          {canStopDelegation(session) && (
            <button type="button" className={cn(actionButton, 'hover:text-destructive')} onClick={() => void stop()} disabled={stopping}
              aria-label={t('teams.activity.stop', 'Stop')} title={t('teams.activity.stop', 'Stop')}>
              <Square aria-hidden="true" className="size-3.5 fill-current" />
            </button>
          )}
        </div>
      </div>
      {messageOpen && (
        <form
          className="mt-1.5 flex items-center gap-1 pl-7"
          onSubmit={(e) => { e.preventDefault(); send() }}
        >
          <input
            ref={inputRef}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); setMessageOpen(false) } }}
            placeholder={t('teams.activity.messagePlaceholder', 'Message {{name}}…', { name: info?.label ?? delegation.title })}
            aria-label={t('teams.activity.messageLabel', 'Message to this session')}
            className="h-7 in-data-compact:h-9 min-w-0 flex-1 rounded-md border border-subtle bg-background px-2 text-label-sm outline-none focus:border-strong"
          />
          <button type="submit" className={actionButton} disabled={!draft.trim()}
            aria-label={t('teams.activity.send', 'Send')} title={t('teams.activity.send', 'Send')}>
            <Send aria-hidden="true" className="size-4" />
          </button>
          <button type="button" className={actionButton} onClick={() => setMessageOpen(false)}
            aria-label={t('teams.activity.cancel', 'Cancel')} title={t('teams.activity.cancel', 'Cancel')}>
            <X aria-hidden="true" className="size-4" />
          </button>
        </form>
      )}
    </li>
  )
}
