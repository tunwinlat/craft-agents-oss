import { expect, test } from 'bun:test'
import { inPrimaryFilter, type PrimaryFilterKind } from '../session-buckets'

const KINDS: PrimaryFilterKind[] = ['allSessions', 'state', 'flagged', 'label', 'view', 'archived', 'automationRuns', 'private']
const where = (s: Parameters<typeof inPrimaryFilter>[0]) => KINDS.filter(k => inPrimaryFilter(s, k))

test('regular sessions: everywhere but Automation runs and Private', () => {
  expect(where({})).toEqual(['allSessions', 'state', 'flagged', 'label', 'view'])
  expect(where({ isArchived: true })).toEqual(['archived'])
})

test('automation runs leave All Sessions and its statuses, but keep explicit lists', () => {
  const run = { triggeredBy: { automationName: 'Daily digest' } }
  expect(where(run)).toEqual(['flagged', 'label', 'view', 'automationRuns'])
  expect(where({ ...run, isArchived: true })).toEqual(['archived'])
})

test('private sessions appear only in Private, archived or not', () => {
  expect(where({ isPrivate: true })).toEqual(['private'])
  expect(where({ isPrivate: true, isArchived: true, triggeredBy: {} })).toEqual(['private'])
})
