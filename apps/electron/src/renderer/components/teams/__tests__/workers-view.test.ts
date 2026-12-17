import { describe, expect, test } from 'bun:test'
import type { MemberWorkersInfo, TeamWorker, TeamWorkersConfig, WorkerStats } from '@craft-agent/shared/teams/types'
import { WORKERS_CEILINGS, WORKERS_DEFAULTS, WORKER_LIMITS } from '@craft-agent/shared/teams/workers-storage'
import {
  assignedModelStatus, capInputValue, changesNewestFirst, diffWorkerDraft, effectiveWorkersConfig, lastRanOn, memberTierRows,
  memberWorkerCount, parseCapInput, parsePruneDays, PRUNE_DEFAULT_DAYS, pruneKey, pruneTotals, selectPruneCandidates,
  toSingleLine, toWorkerDraft, validateWorkerDraft, workerChipState, WORKERS_CAP_CEILINGS, WORKERS_DEFAULT_CONFIG, WORKER_FIELD_LIMITS,
  type WorkerRowData,
} from '../workers-view'

const DAY = 24 * 60 * 60 * 1000
const NOW = 1_000 * DAY

const worker = (id: string, extra: Partial<WorkerRowData> = {}): WorkerRowData => ({
  id, owner: 'dev', name: id, status: 'active', scope: 'scope', permissionMode: 'ask', sources: [], returns: 'data',
  createdAt: '2026-01-01T00:00:00Z', changes: [], instructions: 'do it', revision: 'r1', path: `/path/to/${id}.md`, running: 0, ...extra,
})
const stats = (extra: Partial<WorkerStats> = {}): WorkerStats => ({
  useCount: 1, outcomes: { pass: 0, fail: 0, partial: 0, unstructured: 0 }, verdicts: { accepted: 0, reworked: 0, discarded: 0 }, costUsd: 0, costUnknownTasks: 0, ...extra,
})

describe('mirrored constants', () => {
  // The renderer can't import workers-storage at runtime (file system): keep the mirror honest
  test('defaults, ceilings and limits equal the shared module', () => {
    expect(WORKERS_DEFAULT_CONFIG).toEqual(WORKERS_DEFAULTS)
    expect(WORKERS_CAP_CEILINGS).toEqual(WORKERS_CEILINGS)
    expect(WORKER_FIELD_LIMITS.name).toBe(WORKER_LIMITS.name)
    expect(WORKER_FIELD_LIMITS.scope).toBe(WORKER_LIMITS.scope)
    expect(WORKER_FIELD_LIMITS.instructions).toBe(WORKER_LIMITS.instructions)
  })
})

describe('caps', () => {
  test('empty means the default; whole numbers from 1 to the ceiling are accepted', () => {
    expect(parseCapInput('', 'maxPerMember')).toEqual({})
    expect(parseCapInput('  ', 'maxPerMember')).toEqual({})
    expect(parseCapInput('7', 'maxPerMember')).toEqual({ value: 7 })
    expect(parseCapInput(String(WORKERS_CAP_CEILINGS.maxPerMember), 'maxPerMember')).toEqual({ value: 20 })
  })

  test('failure paths: not a number, zero, negative, decimal, above the ceiling (the problem names the ceiling)', () => {
    for (const bad of ['abc', '0', '-1', '1.5', '1e3', '0x10', '３']) {
      expect(parseCapInput(bad, 'maxConcurrentPerMember').problem).toEqual({ kind: 'not-integer' })
    }
    expect(parseCapInput('9', 'maxConcurrentPerMember').problem).toEqual({ kind: 'ceiling', ceiling: 8 })
    expect(parseCapInput('17', 'maxConcurrentPerTeam').problem).toEqual({ kind: 'ceiling', ceiling: 16 })
    expect(parseCapInput('99999999999999999999', 'maxPerMember').problem).toBeDefined()
  })

  test('an input holding the default (or nothing saved) shows empty, so the default is the placeholder', () => {
    expect(capInputValue(undefined, 'maxPerMember')).toBe('')
    expect(capInputValue({ ...WORKERS_DEFAULT_CONFIG, maxPerMember: 5 }, 'maxPerMember')).toBe('')
    expect(capInputValue({ ...WORKERS_DEFAULT_CONFIG, maxPerMember: 9 }, 'maxPerMember')).toBe('9')
  })
})

describe('worker model', () => {
  const connections = [{ slug: 'main', name: 'Main', providerType: 'anthropic', models: ['haiku-5-5', 'sonnet-5-5'] }]
  const assigned = (connection: string, model: string): TeamWorkersConfig => ({ ...WORKERS_DEFAULT_CONFIG, enabled: true, model: { mode: 'assigned', connection, model } })

  test('Auto and no config are always fine', () => {
    expect(assignedModelStatus(undefined, [])).toBe('ok')
    expect(assignedModelStatus({ ...WORKERS_DEFAULT_CONFIG, enabled: true }, [])).toBe('ok')
  })

  test('Assigned: ok, connection gone, model no longer offered', () => {
    expect(assignedModelStatus(assigned('main', 'haiku-5-5'), connections)).toBe('ok')
    expect(assignedModelStatus(assigned('old', 'haiku-5-5'), connections)).toBe('connection-missing')
    expect(assignedModelStatus(assigned('main', 'retired'), connections)).toBe('model-missing')
  })

  test('workers config falls back to the shipped defaults, workers off', () => {
    expect(effectiveWorkersConfig(undefined)).toEqual(WORKERS_DEFAULT_CONFIG)
    expect(effectiveWorkersConfig(undefined).enabled).toBe(false)
  })
})

describe('per-member tier status', () => {
  const info = (memberId: string, tier: MemberWorkersInfo['tier']): Pick<MemberWorkersInfo, 'memberId' | 'tier'> => ({ memberId, tier })

  test('a refused member is a warning row carrying the server message and reason', () => {
    const rows = memberTierRows([
      info('dev', { ok: false, reason: 'not-lower', message: "Sonnet 5.5 is the same tier as this member's model; this member can't use workers", workerModel: { connection: 'main', model: 'sonnet-5-5', tier: 'balanced' } }),
    ])
    expect(rows).toEqual([{ memberId: 'dev', ok: false, reason: 'not-lower', message: "Sonnet 5.5 is the same tier as this member's model; this member can't use workers" }])
  })

  test('an ok member shows the model workers will use', () => {
    const rows = memberTierRows([info('lead2', { ok: true, workerModel: { connection: 'main', model: 'haiku-5-5', tier: 'fast' }, memberModel: { connection: 'main', model: 'opus-5-5', tier: 'best' } })])
    expect(rows).toEqual([{ memberId: 'lead2', ok: true, workerModel: { connection: 'main', model: 'haiku-5-5' } }])
  })

  test('a refusal without text and an ok without a model still produce a row (the view supplies the wording)', () => {
    expect(memberTierRows([info('a', { ok: false })])).toEqual([{ memberId: 'a', ok: false }])
    expect(memberTierRows([info('b', { ok: true })])).toEqual([{ memberId: 'b', ok: true }])
  })
})

describe('worker rows', () => {
  test('state is Active or Archived only (workers have no model of their own, so there is no "model removed")', () => {
    expect(workerChipState({ status: 'active' })).toBe('active')
    expect(workerChipState({ status: 'archived' })).toBe('archived')
  })

  test('"last ran on" comes from the stats, if the worker ever ran', () => {
    expect(lastRanOn({})).toBeUndefined()
    expect(lastRanOn({ stats: {} })).toBeUndefined()
    expect(lastRanOn({ stats: { lastModel: { connection: 'main', model: 'haiku-5-5' } } })).toBe('haiku-5-5')
  })

  test('change log shows newest first without touching the input', () => {
    const log = [{ at: '2026-01-01T00:00:00Z' }, { at: '2026-02-01T00:00:00Z' }]
    expect(changesNewestFirst(log).map(c => c.at)).toEqual(['2026-02-01T00:00:00Z', '2026-01-01T00:00:00Z'])
    expect(log[0]!.at).toBe('2026-01-01T00:00:00Z')
  })

  test('the delete-member dialog counts the member\'s active workers', () => {
    const members = [{ memberId: 'dev', workers: [worker('a'), worker('b'), worker('c', { status: 'archived' })] }, { memberId: 'ux', workers: [] }]
    expect(memberWorkerCount(members, 'dev')).toBe(2)
    expect(memberWorkerCount(members, 'ux')).toBe(0)
    expect(memberWorkerCount(members, 'nobody')).toBe(0)
    expect(memberWorkerCount(undefined, 'dev')).toBe(0)
  })
})

describe('prune selection', () => {
  const items = [
    { memberId: 'dev', worker: worker('never') },
    { memberId: 'dev', worker: worker('recent', { stats: stats({ useCount: 3, lastUsedAt: NOW - 2 * DAY }) }) },
    { memberId: 'dev', worker: worker('stale', { stats: stats({ useCount: 3, lastUsedAt: NOW - 45 * DAY, costUsd: 1.5, costUnknownTasks: 1 }) }) },
    { memberId: 'dev', worker: worker('stale-no-date', { stats: stats({ useCount: 2 }) }) },
    { memberId: 'dev', worker: worker('running', { running: 1 }) },
    { memberId: 'dev', worker: worker('archived', { status: 'archived' }) },
    { memberId: 'ux', worker: worker('ux-never') },
  ]

  test('never used and not used for 30 days; not recent, running or archived ones', () => {
    const ids = selectPruneCandidates(items, NOW, PRUNE_DEFAULT_DAYS).map(c => c.workerId)
    expect(ids).toEqual(['never', 'stale', 'stale-no-date', 'ux-never'])
    expect(PRUNE_DEFAULT_DAYS).toBe(30)
  })

  test('reasons and per-member scoping', () => {
    const dev = selectPruneCandidates(items, NOW, 30, 'dev')
    expect(dev.map(c => [c.workerId, c.reason])).toEqual([['never', 'never'], ['stale', 'stale'], ['stale-no-date', 'stale']])
    expect(selectPruneCandidates(items, NOW, 30, 'nobody')).toEqual([])
  })

  test('a longer window offers fewer, a shorter one more; 0 days offers every used worker that is not running', () => {
    expect(selectPruneCandidates(items, NOW, 60).map(c => c.workerId)).toEqual(['never', 'stale-no-date', 'ux-never'])
    expect(selectPruneCandidates(items, NOW, 1).map(c => c.workerId)).toContain('recent')
  })

  test('totals count the checked ones and flag unknown cost', () => {
    const candidates = selectPruneCandidates(items, NOW, 30)
    const all = new Set(candidates.map(pruneKey))
    expect(pruneTotals(candidates, all)).toEqual({ count: 4, costUsd: 1.5, costUnknown: true })
    const onlyNever = new Set([pruneKey({ memberId: 'dev', workerId: 'never' })])
    expect(pruneTotals(candidates, onlyNever)).toEqual({ count: 1, costUsd: 0, costUnknown: false })
    expect(pruneTotals(candidates, new Set())).toEqual({ count: 0, costUsd: 0, costUnknown: false })
  })

  test('the days input falls back to 30 for anything but a whole number', () => {
    expect(parsePruneDays('14')).toBe(14)
    expect(parsePruneDays(' 0 ')).toBe(0)
    for (const bad of ['', 'abc', '-3', '2.5']) expect(parsePruneDays(bad)).toBe(30)
    expect(parsePruneDays('99999999')).toBe(3650)
  })
})

describe('worker editor draft', () => {
  const base = worker('w', { name: 'Formatter', scope: 'Reformat', instructions: 'Use prettier', permissionMode: 'ask', returns: 'diff', sources: ['docs'] })

  test('a draft starts from the worker; an untouched draft changes nothing', () => {
    const d = toWorkerDraft(base)
    expect(d).toEqual({ name: 'Formatter', scope: 'Reformat', instructions: 'Use prettier', permissionMode: 'ask', returns: 'diff', sources: ['docs'] })
    expect(diffWorkerDraft(d, toWorkerDraft(base))).toEqual({})
  })

  test('only changed fields are sent; names and scopes are trimmed', () => {
    const original = toWorkerDraft(base)
    const draft = { ...original, name: '  Formatter 2 ', permissionMode: 'safe' as const, sources: ['docs', 'wiki'] }
    expect(diffWorkerDraft(draft, original)).toEqual({ name: 'Formatter 2', permissionMode: 'safe', sources: ['docs', 'wiki'] })
  })

  test('validation: required fields and length limits', () => {
    const ok = toWorkerDraft(base)
    expect(validateWorkerDraft(ok)).toEqual([])
    expect(validateWorkerDraft({ ...ok, name: '  ', scope: '' })).toEqual(['name-required', 'scope-required'])
    expect(validateWorkerDraft({ ...ok, name: 'x'.repeat(WORKER_LIMITS.name + 1) })).toEqual(['name-too-long'])
    expect(validateWorkerDraft({ ...ok, scope: 'x'.repeat(WORKER_LIMITS.scope + 1) })).toEqual(['scope-too-long'])
    expect(validateWorkerDraft({ ...ok, instructions: 'x'.repeat(WORKER_LIMITS.instructions + 1) })).toEqual(['instructions-too-long'])
  })
})

describe('single-line fields', () => {
  test('line breaks, tabs, control characters and Unicode separators become one space', () => {
    expect(toSingleLine('a\nb')).toBe('a b')
    expect(toSingleLine('a\r\n\r\nb')).toBe('a b')
    expect(toSingleLine('a\tb\u0000c\u001bd\u007fe\u0085f\u2028g\u2029h')).toBe('a b c d e f g h')
    expect(toSingleLine('plain text, kept as is ')).toBe('plain text, kept as is ')
    expect(toSingleLine('')).toBe('')
  })

  test('the result never contains what storage refuses', () => {
    const nasty = 'x\n\u001b[31my\u2028z\u009f'
    expect(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(toSingleLine(nasty))).toBe(false)
  })
})
