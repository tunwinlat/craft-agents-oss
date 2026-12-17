import { beforeAll, describe, expect, it, mock } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ReactElement } from 'react'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import en from '../../../../../../../packages/shared/src/i18n/locales/en.json'
import type { AgentTeam, SessionDelegation } from '@craft-agent/shared/teams/types'
import type { SessionMeta } from '@/atoms/sessions'
import { buildMappedTree, filterInactiveTeams } from '../mapped-tree'

// MappedView pulls in @craft-agent/ui (pdfjs worker via Vite's `?url`) and the app shell context.
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: '' }))
mock.module('pdfjs-dist', () => ({ GlobalWorkerOptions: { workerSrc: '' }, getDocument: () => ({}) }))
mock.module('@/context/ThemeContext', () => ({ useTheme: () => ({ isDark: false }) }))

let MappedTreeView: typeof import('../MappedView').MappedTreeView
beforeAll(async () => {
  MappedTreeView = (await import('../MappedView')).MappedTreeView
})

const H = 3_600_000
const NOW = 1_000 * H
const team = { slug: 'backend', name: 'Backend', lead: 'lead', profiles: [{ id: 'lead', name: 'Lead' }, { id: 'dev', name: 'Dev', role: 'Engineer' }] } as unknown as AgentTeam
const del = (kind: SessionDelegation['kind'], status: SessionDelegation['status'], at: number, title = 'Build the API'): SessionDelegation =>
  ({ kind, status, title, task: 't', startedAt: at, updatedAt: at })
const mk = (id: string, extra: Partial<SessionMeta> = {}): SessionMeta => ({ id, workspaceId: 'w', projectId: 'p', ...extra })
const ORCH = mk('orch', { name: 'Atlas orchestrator' })

async function render(element: ReactElement): Promise<string> {
  const i18n = createInstance()
  await i18n.init({ lng: 'en', keySeparator: false, resources: { en: { translation: en as Record<string, string> } } })
  return renderToStaticMarkup(<I18nextProvider i18n={i18n}>{element}</I18nextProvider>)
}

function view(sessions: SessionMeta[], opts: { showInactive?: boolean; hasPendingPrompt?: (id: string) => boolean; orientation?: 'horizontal' | 'vertical' } = {}) {
  const tree = buildMappedTree({ orchestrator: ORCH, sessions: [ORCH, ...sessions], teams: [team], hasPendingPrompt: opts.hasPendingPrompt })
  const { visible, hidden } = filterInactiveTeams(tree, NOW)
  return (
    <MappedTreeView
      tree={tree} visibleTeams={visible} hiddenTeams={hidden} showInactive={opts.showInactive ?? false}
      onShowInactiveChange={() => {}} orientation={opts.orientation ?? 'horizontal'} canToggleOrientation
      onOrientationChange={() => {}} now={NOW} onOpenSession={() => {}}
    />
  )
}

const lead = (id: string, status: SessionDelegation['status'], at: number, extra: Partial<SessionMeta> = {}) =>
  mk(id, { parentSessionId: 'orch', team: { teamSlug: 'backend', profileId: 'lead' }, delegation: del('team', status, at), lastMessageAt: at, ...extra })

describe('MappedTreeView markup', () => {
  it('is an ARIA tree with one tab stop, levels, labelled nodes and live regions', async () => {
    const html = await render(view([
      lead('l1', 'running', NOW - H, { isProcessing: true }),
      mk('m1', { parentSessionId: 'l1', team: { teamSlug: 'backend', profileId: 'dev' }, delegation: del('member', 'running', NOW - H, 'Write tests'), isProcessing: true, lastMessageAt: NOW - H }),
    ]))
    expect(html).toContain('role="tree"')
    expect(html).toContain('aria-label="Project map: orchestrator, teams and members"')
    expect((html.match(/role="treeitem"/g) ?? []).length).toBe(3)
    expect(html).toContain('aria-level="1"')
    expect(html).toContain('aria-level="2"')
    expect(html).toContain('aria-level="3"')
    // roving tabindex: exactly one treeitem is a tab stop
    expect((html.match(/role="treeitem"[^>]*tabindex="0"|tabindex="0"[^>]*role="treeitem"/g) ?? []).length).toBe(1)
    expect(html).toContain('Backend team, Working: Build the API, last active 1h ago')
    expect(html).toContain('Dev, member of Backend, Working: Write tests')
    // one polite live region and one alert region (the spinner's own status role sits in an aria-hidden wrapper)
    expect((html.match(/aria-live="polite"/g) ?? []).length).toBe(1)
    expect(html).toContain('aria-hidden="true" class="inline-flex"><span class="spinner')
    expect((html.match(/role="alert"/g) ?? []).length).toBe(1)
    // state is icon + text, never colour alone
    expect(html).toContain('Working</span>')
  })

  it('renders child-authored text as plain text, not markup', async () => {
    const evil = '<img src=x onerror=alert(1)> **bold**'
    const html = await render(view([lead('l1', 'running', NOW - H, { isProcessing: true, delegation: del('team', 'running', NOW - H, evil) })]))
    expect(html).not.toContain('<img')
    expect(html).not.toContain('<strong>')
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt; **bold**')
  })

  it('S9: a private child never appears, with or without Private unlocked', async () => {
    const html = await render(view([
      lead('priv', 'running', NOW - H, { isPrivate: true, isProcessing: true, delegation: del('team', 'running', NOW - H, 'Secret plan') }),
    ]))
    expect(html).not.toContain('Secret plan')
    expect(html).toContain('No teams used yet')
  })

  it('shows "needs your input" for a hidden session waiting on a prompt', async () => {
    const html = await render(view([lead('l1', 'running', NOW - H, { isProcessing: true })], { hasPendingPrompt: id => id === 'l1' }))
    expect(html).toContain('Needs your input')
  })

  it('24h rule: an idle team is left out with a "Show N inactive teams" footer, and dimmed when shown', async () => {
    const old = lead('old', 'delivered', NOW - 30 * H)
    const collapsed = await render(view([old]))
    expect(collapsed).not.toContain('Backend team')
    expect(collapsed).toContain('Show 1 inactive team')
    const shown = await render(view([old], { showInactive: true }))
    expect(shown).toContain('Backend team')
    expect(shown).toContain('opacity-60')
    expect(shown).toContain('Hide inactive teams')
  })

  it('vertical orientation is exposed on the tree', async () => {
    expect(await render(view([], { orientation: 'vertical' }))).toContain('aria-orientation="vertical"')
  })
})
