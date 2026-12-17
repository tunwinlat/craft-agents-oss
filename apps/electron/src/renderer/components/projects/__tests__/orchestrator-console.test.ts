import { describe, expect, it } from 'bun:test'
import type { AgentTeam, SessionDelegation } from '@craft-agent/shared/teams/types'
import type { SessionMeta } from '@/atoms/sessions'
import { buildMappedTree } from '../mapped-tree'
import {
  buildLedgerPreview, buildStripModel, LEDGER_MAX_CHARS, LEDGER_PREVIEW_LINE_MAX_CHARS, plainLine, readLedger, STRIP_MAX_CHIPS,
} from '../orchestrator-console'

const H = 3_600_000
const NOW = 1_000 * H
const mkTeam = (slug: string, name: string): AgentTeam =>
  ({ slug, name, lead: 'lead', profiles: [{ id: 'lead', name: 'Lead' }] }) as unknown as AgentTeam
const TEAMS = ['backend', 'qa', 'docs', 'design', 'infra', 'data'].map(s => mkTeam(s, s[0]!.toUpperCase() + s.slice(1)))
const del = (status: SessionDelegation['status'], at: number, title: string): SessionDelegation =>
  ({ kind: 'team', status, title, task: title, startedAt: at, updatedAt: at })
const mk = (id: string, extra: Partial<SessionMeta> = {}): SessionMeta => ({ id, workspaceId: 'w', projectId: 'p', ...extra })
const ORCH = mk('orch')
const lead = (slug: string, status: SessionDelegation['status'], at: number, title: string, extra: Partial<SessionMeta> = {}) =>
  mk(`s-${slug}-${at}`, { parentSessionId: 'orch', team: { teamSlug: slug, profileId: 'lead' }, delegation: del(status, at, title), lastMessageAt: at, ...extra })

function model(sessions: SessionMeta[], opts: { pending?: string[]; now?: number } = {}) {
  const tree = buildMappedTree({ orchestrator: ORCH, sessions: [ORCH, ...sessions], teams: TEAMS, hasPendingPrompt: id => !!opts.pending?.includes(id) })
  return buildStripModel(tree, opts.now ?? NOW)
}

describe('buildStripModel', () => {
  it('concurrent assignments of one team: one chip each, opening its own lead, counted per assignment', () => {
    const a = lead('backend', 'running', NOW - 3 * H, 'Build the API', { isProcessing: true })
    const b = lead('backend', 'running', NOW - 1 * H, 'Fix the login', { isProcessing: true })
    const finished = lead('backend', 'delivered', NOW - 5 * H, 'Old chore')
    const m = model([a, b, finished])
    expect(m.all.map(c => [c.key, c.task, c.sessionId, c.assignment])).toEqual([
      ['backend', 'Build the API', a.id, { index: 1, total: 2 }],
      [`backend#${b.id}`, 'Fix the login', b.id, { index: 2, total: 2 }],
    ])
    expect(m.working).toBe(2)
    expect(new Set(m.all.map(c => c.key)).size).toBe(2)
    // a lone running lead (plus a finished one) stays a single plain chip
    const single = model([a, finished])
    expect(single.all.map(c => [c.key, c.sessionId, c.assignment])).toEqual([['backend', a.id, undefined]])
    // the running lead is older than a finished one: the chip still shows and opens the running lead
    const newerDone = lead('backend', 'delivered', NOW - 1 * H, 'Quick chore')
    const older = model([a, newerDone])
    expect(older.all.map(c => [c.key, c.task, c.sessionId, c.state])).toEqual([['backend', 'Build the API', a.id, 'working']])
  })

  it('is empty with no delegations', () => {
    const m = model([])
    expect(m.empty).toBe(true)
    expect(m.all).toEqual([])
    expect(m.working).toBe(0)
    expect(m.attention).toBe(0)
  })

  it('summarises like the Map: Backend working, QA blocked on a prompt', () => {
    const backend = lead('backend', 'running', NOW - H, 'Wire up auth', { isProcessing: true })
    const qa = lead('qa', 'running', NOW - 2 * H, 'Approve the release checklist', { isProcessing: true })
    const m = model([backend, qa], { pending: [qa.id] })
    expect(m.working).toBe(1)
    expect(m.attention).toBe(1)
    // attention first, then working
    expect(m.all.map(c => [c.name, c.state])).toEqual([['Qa', 'needs-input'], ['Backend', 'working']])
    expect(m.all[1]!.task).toBe('Wire up auth')
    expect(m.all[1]!.sessionId).toBe(backend.id)
    expect(m.all[0]!.attention).toBe(true)
    expect(m.all[1]!.attention).toBe(false)
  })

  it('orders attention (input, failed, review) before working before idle; ties keep recency order', () => {
    const m = model([
      lead('docs', 'delivered', NOW - 1 * H, 'Docs', { sessionStatus: 'needs-review' }),
      lead('infra', 'running', NOW - 3 * H, 'Infra', { isProcessing: true }),
      lead('design', 'delivered', NOW - 2 * H, 'Design'),
      lead('data', 'failed', NOW - 4 * H, 'Data'),
      lead('backend', 'running', NOW - 5 * H, 'Backend', { isProcessing: true }),
      lead('qa', 'delivered', NOW - 6 * H, 'QA'),
    ])
    expect(m.all.map(c => c.name)).toEqual(['Data', 'Docs', 'Infra', 'Backend', 'Design', 'Qa'])
    expect(m.all.map(c => c.state)).toEqual(['failed', 'needs-review', 'working', 'working', 'idle', 'idle'])
  })

  it('shows at most four chips inline and counts the rest', () => {
    const sessions = TEAMS.map((t, i) => lead(t.slug, 'running', NOW - (i + 1) * H, t.name, { isProcessing: true }))
    const m = model(sessions)
    expect(STRIP_MAX_CHIPS).toBe(4)
    expect(m.inline).toHaveLength(4)
    expect(m.overflow).toBe(2)
    expect(m.all).toHaveLength(6)
    expect(m.working).toBe(6)
  })

  it('applies the 24h rule like the Map: an idle team drops out, a failed idle team stays', () => {
    const m = model([
      lead('backend', 'delivered', NOW - 30 * H, 'Old work'),
      lead('qa', 'failed', NOW - 30 * H, 'Broke the build'),
      lead('docs', 'delivered', NOW - 2 * H, 'Fresh'),
    ])
    expect(m.all.map(c => c.name).sort()).toEqual(['Docs', 'Qa'])
    expect(m.all.find(c => c.name === 'Qa')!.state).toBe('failed')
    expect(m.all.find(c => c.name === 'Qa')!.task).toBe('Broke the build')
  })

  it('never includes private, hidden or archived sessions or other projects (S9)', () => {
    const m = model([
      lead('backend', 'running', NOW - H, 'Private work', { isProcessing: true, isPrivate: true }),
      lead('qa', 'running', NOW - H, 'Hidden work', { isProcessing: true, hidden: true }),
      lead('docs', 'running', NOW - H, 'Archived work', { isProcessing: true, isArchived: true }),
      lead('design', 'running', NOW - H, 'Other project', { isProcessing: true, projectId: 'other' }),
    ])
    expect(m.empty).toBe(true)
  })

  it('keeps child-authored text as data (no markup is produced here)', () => {
    const evil = '<img src=x onerror=alert(1)> **bold**'
    const m = model([lead('backend', 'running', NOW - H, evil, { isProcessing: true })])
    expect(m.all[0]!.task).toBe(evil)
  })
})

describe('plainLine / buildLedgerPreview', () => {
  it('strips markdown, links, images, html and list markers', () => {
    expect(plainLine('## **Goal**: ship v2 by Fri')).toBe('Goal: ship v2 by Fri')
    expect(plainLine('- [ ] write [the docs](https://example.com/x)')).toBe('write the docs')
    expect(plainLine('1. ![diagram](http://example.com/a.png) done')).toBe('diagram done')
    expect(plainLine('> use `bun test` <b>now</b>')).toBe('use bun test now')
  })

  it('previews the first three non-empty lines and says when there is more', () => {
    const p = buildLedgerPreview('# Goal\n\nShip v2\n\n## Decisions\n- Use Postgres\n- Skip mobile\n')
    expect(p.lines).toEqual(['Goal', 'Ship v2', 'Decisions'])
    expect(p.hasMore).toBe(true)
    const short = buildLedgerPreview('One line only\n')
    expect(short.lines).toEqual(['One line only'])
    expect(short.hasMore).toBe(false)
  })

  it('cuts long lines for the preview and flags them as more', () => {
    const p = buildLedgerPreview('x'.repeat(400))
    expect(p.lines[0]!.length).toBeLessThanOrEqual(LEDGER_PREVIEW_LINE_MAX_CHARS)
    expect(p.lines[0]!.endsWith('…')).toBe(true)
    expect(p.hasMore).toBe(true)
  })

  it('caps the expanded text at the server limit and leaves it untouched otherwise', () => {
    const text = '- <b>raw</b> [link](x)\n'.repeat(1_000)
    const p = buildLedgerPreview(text)
    expect(p.full.length).toBe(LEDGER_MAX_CHARS)
    expect(p.hasMore).toBe(true)
    // the expanded text is the source verbatim (rendered as text by the component), not the stripped preview
    expect(p.full.startsWith('- <b>raw</b> [link](x)\n')).toBe(true)
  })
})

describe('readLedger', () => {
  const ok = (markdown: string | null) => ({ getProjectState: async () => ({ markdown }) })

  it('is unavailable when the method is missing (older preload or server)', async () => {
    expect(await readLedger(undefined, 'w', 'p')).toEqual({ status: 'unavailable' })
    expect(await readLedger({}, 'w', 'p')).toEqual({ status: 'unavailable' })
    expect(await readLedger({ getProjectState: 'nope' as never }, 'w', 'p')).toEqual({ status: 'unavailable' })
  })

  it('maps null, blank text and a null reply to the empty state', async () => {
    expect(await readLedger(ok(null), 'w', 'p')).toEqual({ status: 'empty' })
    expect(await readLedger(ok('  \n '), 'w', 'p')).toEqual({ status: 'empty' })
    expect(await readLedger({ getProjectState: async () => null }, 'w', 'p')).toEqual({ status: 'empty' })
  })

  it('returns the text when there is some, and passes the workspace and project through', async () => {
    const calls: unknown[][] = []
    const api = { getProjectState: async (...args: unknown[]) => { calls.push(args); return { markdown: '# Goal\nShip' } } }
    expect(await readLedger(api as never, 'ws-1', 'acme')).toEqual({ status: 'ready', markdown: '# Goal\nShip' })
    expect(calls).toEqual([['ws-1', 'acme']])
  })

  it('maps a rejection or a malformed reply to the error state', async () => {
    expect(await readLedger({ getProjectState: async () => { throw new Error('boom') } }, 'w', 'p')).toEqual({ status: 'error' })
    expect(await readLedger({ getProjectState: async () => ({ markdown: 42 }) as never }, 'w', 'p')).toEqual({ status: 'error' })
  })
})
