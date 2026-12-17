/**
 * The orchestrator command centre (orchestration-mode project space) in isolation, and the same
 * project in standard mode for comparison. Built from the real components with fixture data:
 *
 * - orchestration: command bar (one header row) · needs-input banner · live team strip · STATE.md
 *   ledger line · transcript with a team report card · composer
 * - standard: the project's list header with its ⋯ "Switch to orchestrator mode", the session list
 *   and the orchestrator as a normal session with the normal chat header and rename
 *
 * Variants cover the ledger states (text / empty / error / missing method), an empty strip, many teams
 * and a narrow panel. The screenshot harness mounts `OrchestratorConsoleDemo` directly.
 */

import * as React from 'react'
import { Circle, CircleDot, X } from 'lucide-react'
import type { AgentTeam, SessionDelegation } from '@craft-agent/shared/teams/types'
import { AppShellProvider } from '@/context/AppShellContext'
import { ChatHeader } from '@/components/app-shell/chat-header/ChatHeader'
import { PanelHeader } from '@/components/app-shell/PanelHeader'
import { HeaderIconButton } from '@/components/ui/HeaderIconButton'
import { PanelHeaderCenterButton } from '@/components/ui/PanelHeaderCenterButton'
import { TeamReportMessage } from '@/components/app-shell/chat-display/TeamReportMessage'
import { NeedsInputBanner } from '@/components/projects/NeedsInputBanner'
import { OrchestratorCommandBar } from '@/components/projects/OrchestratorCommandBar'
import { OrchestratorLedger } from '@/components/projects/OrchestratorLedger'
import { OrchestratorStripView } from '@/components/projects/OrchestratorStrip'
import { ProjectListModeMenu } from '@/components/projects/ProjectListModeMenu'
import { buildMappedTree } from '@/components/projects/mapped-tree'
import { buildStripModel, type LedgerState } from '@/components/projects/orchestrator-console'
import type { SessionMeta } from '@/atoms/sessions'
import type { SessionStatus } from '@/config/session-status-config'
import { Archive } from 'lucide-react'
import { cn } from '@/lib/utils'
import { playgroundAppShellValue } from '../PlaygroundAppShellProvider'
import { ensureMockElectronAPI } from '../mock-utils'
import type { ComponentEntry } from './types'

const PROJECT = { id: 'p-acme', slug: 'acme', name: 'Acme Website', workingDirectory: '/path/to/acme' }
const M = 60_000
const H = 3_600_000

const TEAMS: AgentTeam[] = [
  { slug: 'backend', name: 'Backend', icon: '⚙️', lead: 'lead', profiles: [{ id: 'lead', name: 'Lead' }, { id: 'dev', name: 'Dev', role: 'Engineer' }] },
  { slug: 'qa', name: 'Frontend QA', icon: '🧪', lead: 'lead', profiles: [{ id: 'lead', name: 'Lead' }] },
  { slug: 'docs', name: 'Docs', icon: '📝', lead: 'lead', profiles: [{ id: 'lead', name: 'Lead' }] },
  { slug: 'design', name: 'Design', icon: '🎨', lead: 'lead', profiles: [{ id: 'lead', name: 'Lead' }] },
  { slug: 'infra', name: 'Infra', icon: '🏗️', lead: 'lead', profiles: [{ id: 'lead', name: 'Lead' }] },
  { slug: 'data', name: 'Data', icon: '📊', lead: 'lead', profiles: [{ id: 'lead', name: 'Lead' }] },
] as unknown as AgentTeam[]

const del = (status: SessionDelegation['status'], at: number, title: string): SessionDelegation =>
  ({ kind: 'team', status, title, task: title, startedAt: at, updatedAt: at })
const lead = (slug: string, status: SessionDelegation['status'], ago: number, title: string, extra: Partial<SessionMeta> = {}): SessionMeta => ({
  id: `s-${slug}`, workspaceId: 'w', projectId: PROJECT.id, parentSessionId: 'orch',
  team: { teamSlug: slug, profileId: 'lead' }, delegation: del(status, Date.now() - ago, title), lastMessageAt: Date.now() - ago, ...extra,
})

type TeamsScenario = 'busy' | 'many' | 'none'
function scenarioSessions(scenario: TeamsScenario): SessionMeta[] {
  if (scenario === 'none') return []
  const base = [
    lead('backend', 'running', 8 * M, 'Wire up auth for the billing API', { isProcessing: true }),
    lead('qa', 'running', 20 * M, 'Approve the release checklist', { isProcessing: true }),
    lead('docs', 'delivered', 2 * H, 'Draft the changelog', { sessionStatus: 'needs-review' }),
  ]
  if (scenario === 'busy') return base
  return [
    ...base,
    lead('design', 'running', 15 * M, 'Refresh the pricing page hero', { isProcessing: true }),
    lead('infra', 'failed', 3 * H, 'Rotate the staging certificates'),
    lead('data', 'delivered', 5 * H, 'Backfill usage metrics'),
  ]
}

const LEDGER_TEXT = `# Acme Website
Goal: ship v2 of the marketing site by Friday.
## Decisions
- Use the existing design system; no new framework.
- Billing API first, pricing page second.
## Open work
- Backend: auth for billing (in progress)
- Docs: changelog (needs review)`

export type LedgerScenario = 'text' | 'text-open' | 'empty' | 'error' | 'loading' | 'unavailable'
function ledgerState(s: LedgerScenario): LedgerState {
  switch (s) {
    case 'text': case 'text-open': return { status: 'ready', markdown: LEDGER_TEXT }
    case 'empty': return { status: 'empty' }
    case 'error': return { status: 'error' }
    case 'loading': return { status: 'loading' }
    default: return { status: 'unavailable' }
  }
}

const noop = () => {}

function Transcript({ narrow }: { narrow: boolean }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col justify-end gap-3 overflow-hidden px-4 pb-3 pt-4 text-copy">
      <div className="ml-auto max-w-[85%] rounded-2xl bg-fill-hover px-3.5 py-2 text-foreground">Plan the launch and use the Backend and Docs teams.</div>
      <div className="max-w-[90%] text-foreground">I’ve started Backend on the billing API auth and asked Docs to draft the changelog. I’ll report back as they finish.</div>
      <TeamReportMessage
        compactMode
        content={'[Team update — Docs]\n<team_report>\nDrafted the v2 changelog (14 entries) and flagged two breaking changes for review.\n</team_report>'}
        report={{ fromSessionId: 's-docs', profileName: 'Writer', role: 'Technical writer', teamName: 'Docs', outcome: 'delivered' }}
      />
      {!narrow && (
        <div className="max-w-[90%] text-foreground">Thanks. I’ll queue the breaking changes for your review, then continue with the pricing page.</div>
      )}
      <div className="mt-1 rounded-xl border border-subtle px-3 py-2.5 text-label text-tertiary">Message the orchestrator…</div>
    </div>
  )
}

const STATUSES: SessionStatus[] = [
  { id: 'todo', label: 'Todo', resolvedColor: 'var(--text-tertiary)', icon: <Circle strokeWidth={1.75} />, iconColorable: true, category: 'open' },
  { id: 'in-progress', label: 'In Progress', resolvedColor: 'var(--accent-text)', icon: <CircleDot strokeWidth={1.75} />, iconColorable: true, category: 'open' },
]

export interface OrchestratorConsoleDemoProps {
  mode?: 'orchestration' | 'standard'
  teams?: TeamsScenario
  ledger?: LedgerScenario
  /** Panel width in px */
  width?: number
  height?: number
  stripExpanded?: boolean
  needsInputBanner?: boolean
}

export function OrchestratorConsoleDemo({
  mode = 'orchestration', teams = 'busy', ledger = 'text', width = 980, height = 600, stripExpanded = false, needsInputBanner = true,
}: OrchestratorConsoleDemoProps) {
  React.useEffect(() => { ensureMockElectronAPI() }, [])
  const narrow = width < 640 // the 40rem panel container query

  const context = React.useMemo(() => ({
    ...playgroundAppShellValue,
    isCompactMode: false,
    sessionStatuses: STATUSES,
    labels: [],
    rightSidebarButton: <PanelHeaderCenterButton icon={<X className="h-4 w-4" />} tooltip="Close" />,
  }), [])

  const orch: SessionMeta = { id: 'orch', workspaceId: 'w', projectId: PROJECT.id, name: 'Plan the launch and use the Backend and Docs teams', isProcessing: false }
  const sessions = scenarioSessions(teams)
  const model = React.useMemo(
    () => buildStripModel(buildMappedTree({
      orchestrator: orch, sessions: [orch, ...sessions], teams: TEAMS, hasPendingPrompt: id => id === 's-qa',
    }), Date.now()),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [teams],
  )

  return (
    <AppShellProvider value={context}>
      <div className="@container/shell" style={{ width: mode === 'standard' ? Math.max(width, 900) : width }}>
        {mode === 'orchestration' ? (
          <div className="@container/panel flex flex-col overflow-hidden rounded-xl bg-paper shadow-elev-0" style={{ width, height }}>
            <OrchestratorCommandBar
              project={PROJECT}
              onOrchestrator
              view="chat"
              hasOrchestrator
              onViewChange={noop}
              drawerOpen={false}
              drawerId="drawer"
              onToggleDrawer={noop}
              busy={false}
              onOpenSettings={noop}
              onSwitchToStandard={noop}
              onStartFresh={noop}
            />
            {needsInputBanner && teams !== 'none' && (
              <NeedsInputBanner sessions={[{ id: 's-qa', title: 'Frontend QA' }]} onOpen={noop} />
            )}
            <OrchestratorStripView model={model} onOpenSession={noop} onOpenMap={noop} initialExpanded={stripExpanded} />
            <OrchestratorLedger state={ledgerState(ledger)} defaultOpen={ledger === 'text-open'} />
            <Transcript narrow={narrow} />
          </div>
        ) : (
          <div className="flex overflow-hidden rounded-xl bg-paper shadow-elev-0" style={{ width: Math.max(width, 900), height }}>
            {/* The project's list: every session, the orchestrator included as an ordinary one */}
            <div className="flex w-[320px] shrink-0 flex-col border-r border-subtle">
              <PanelHeader
                title={PROJECT.name}
                actions={
                  <>
                    <HeaderIconButton icon={<Archive className="h-4 w-4" />} tooltip="Show archived sessions" />
                    <ProjectListModeMenu project={PROJECT} />
                  </>
                }
              />
              {[
                ['Acme Website · Orchestrator', 'Plan the launch and use the Backend…', true],
                ['Fix the pricing table on mobile', 'Done — the grid wraps below 480px.', false],
                ['Draft the changelog', 'Here is a first pass of the v2 notes…', false],
                ['Audit the checkout flow', 'Three issues found, details below.', false],
              ].map(([title, preview, active]) => (
                <div key={title as string} className={cn('border-b border-subtle px-4 py-2.5', active && 'bg-fill-hover')}>
                  <div className="truncate text-label font-medium text-foreground">{title as string}</div>
                  <div className="truncate text-label-sm text-tertiary">{preview as string}</div>
                </div>
              ))}
            </div>
            {/* The orchestrator as a normal session: normal header, click-to-rename title */}
            <div className="@container/panel flex min-w-0 flex-1 flex-col">
              <ChatHeader
                sessionId="orch"
                item={{ ...orch, name: 'Acme Website · Orchestrator', sessionStatus: 'in-progress', workingDirectory: PROJECT.workingDirectory }}
                title="Acme Website · Orchestrator"
                workingDirectory={PROJECT.workingDirectory}
              />
              <Transcript narrow={false} />
            </div>
          </div>
        )}
      </div>
    </AppShellProvider>
  )
}

export const orchestratorConsoleComponents: ComponentEntry[] = [
  {
    id: 'orchestrator-console',
    name: 'Orchestrator command centre',
    category: 'Chat',
    description: 'Orchestration-mode project space: command bar, live team strip, STATE.md ledger line, transcript; and the same project in standard mode',
    component: OrchestratorConsoleDemo,
    layout: 'top',
    previewOverflow: 'visible',
    props: [
      { name: 'mode', description: 'Project mode', control: { type: 'select', options: [{ label: 'Orchestration', value: 'orchestration' }, { label: 'Standard', value: 'standard' }] }, defaultValue: 'orchestration' },
      { name: 'teams', description: 'Teams in use', control: { type: 'select', options: [{ label: 'Busy (3)', value: 'busy' }, { label: 'Many (6)', value: 'many' }, { label: 'None', value: 'none' }] }, defaultValue: 'busy' },
      { name: 'ledger', description: 'STATE.md line', control: { type: 'select', options: ['text', 'text-open', 'empty', 'error', 'loading', 'unavailable'].map(v => ({ label: v, value: v })) }, defaultValue: 'text' },
      { name: 'width', description: 'Panel width (px)', control: { type: 'number', min: 320, max: 1400, step: 10 }, defaultValue: 980 },
      { name: 'height', description: 'Panel height (px)', control: { type: 'number', min: 300, max: 900, step: 10 }, defaultValue: 600 },
      { name: 'stripExpanded', description: 'Strip list open', control: { type: 'boolean' }, defaultValue: false },
      { name: 'needsInputBanner', description: 'Needs-input banner', control: { type: 'boolean' }, defaultValue: true },
    ],
    variants: [
      { name: 'Orchestration', props: {} },
      { name: 'Orchestration, many teams', props: { teams: 'many', ledger: 'text-open' } },
      { name: 'No teams yet', props: { teams: 'none', ledger: 'empty' } },
      { name: 'Ledger error', props: { ledger: 'error' } },
      { name: 'Ledger missing (older server)', props: { ledger: 'unavailable' } },
      { name: 'Narrow panel', props: { width: 480, height: 640 } },
      { name: 'Narrow, strip open', props: { width: 480, height: 640, stripExpanded: true, teams: 'many' } },
      { name: 'Standard mode', props: { mode: 'standard' } },
    ],
  },
]
