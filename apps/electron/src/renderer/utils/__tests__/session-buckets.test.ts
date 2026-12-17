import { expect, test } from 'bun:test'
import { inPrimaryFilter, type PrimaryFilterKind } from '../session-buckets'

const KINDS: PrimaryFilterKind[] = ['allSessions', 'state', 'flagged', 'label', 'view', 'archived', 'automationRuns', 'private', 'project']
const where = (s: Parameters<typeof inPrimaryFilter>[0]) => KINDS.filter(k => inPrimaryFilter(s, k))

test('regular sessions: everywhere but Automation runs, Private and project spaces', () => {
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

test('project sessions are in no main list, only in the project kind (archived included)', () => {
  expect(where({ projectId: 'p1' })).toEqual(['project'])
  expect(where({ projectId: 'p1', isArchived: true })).toEqual(['project'])
  expect(where({ projectId: 'p1', isArchived: false, triggeredBy: undefined })).toEqual(['project'])
})

test('private wins over a project binding', () => {
  expect(where({ projectId: 'p1', isPrivate: true })).toEqual(['private'])
  expect(where({ projectId: 'p1', isPrivate: true, isArchived: true })).toEqual(['private'])
})

test('an automation run bound to a project goes to the project, not to Automation runs', () => {
  const run = { projectId: 'p1', triggeredBy: { automationName: 'Nightly' } }
  expect(where(run)).toEqual(['project'])
  expect(inPrimaryFilter(run, 'automationRuns')).toBe(false)
})

test('an empty or null projectId means no project', () => {
  expect(where({ projectId: '' })).toEqual(['allSessions', 'state', 'flagged', 'label', 'view'])
  expect(where({ projectId: null })).toEqual(['allSessions', 'state', 'flagged', 'label', 'view'])
})
