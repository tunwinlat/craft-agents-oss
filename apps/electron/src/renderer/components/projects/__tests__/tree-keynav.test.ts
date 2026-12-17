import { expect, test } from 'bun:test'
import { mappedTreeItems, parentKeyOf, treeKeyNav } from '../tree-keynav'

const items = mappedTreeItems([
  { key: 'be', members: [{ key: 'dev' }, { key: 'qa' }] },
  { key: 'ux', members: [] },
])

test('display order: orchestrator, team, its members, next team', () => {
  expect(items.map(i => [i.key, i.level])).toEqual([
    ['orchestrator', 1], ['team:be', 2], ['member:be:dev', 3], ['member:be:qa', 3], ['team:ux', 2],
  ])
})

test('ArrowDown/ArrowUp move through the list and stop at the ends', () => {
  expect(treeKeyNav(items, 'orchestrator', 'ArrowDown')).toEqual({ type: 'focus', key: 'team:be' })
  expect(treeKeyNav(items, 'team:ux', 'ArrowDown')).toEqual({ type: 'none' })
  expect(treeKeyNav(items, 'member:be:qa', 'ArrowUp')).toEqual({ type: 'focus', key: 'member:be:dev' })
  expect(treeKeyNav(items, 'orchestrator', 'ArrowUp')).toEqual({ type: 'none' })
})

test('Home/End jump to the first and last item', () => {
  expect(treeKeyNav(items, 'member:be:dev', 'Home')).toEqual({ type: 'focus', key: 'orchestrator' })
  expect(treeKeyNav(items, 'orchestrator', 'End')).toEqual({ type: 'focus', key: 'team:ux' })
})

test('ArrowRight enters the first child, ArrowLeft goes to the parent', () => {
  expect(treeKeyNav(items, 'team:be', 'ArrowRight')).toEqual({ type: 'focus', key: 'member:be:dev' })
  expect(treeKeyNav(items, 'team:ux', 'ArrowRight')).toEqual({ type: 'none' }) // leaf
  expect(treeKeyNav(items, 'member:be:qa', 'ArrowLeft')).toEqual({ type: 'focus', key: 'team:be' })
  expect(treeKeyNav(items, 'team:ux', 'ArrowLeft')).toEqual({ type: 'focus', key: 'orchestrator' })
  expect(treeKeyNav(items, 'orchestrator', 'ArrowLeft')).toEqual({ type: 'none' })
  expect(parentKeyOf(items, 3)).toBe('team:be')
})

test('Enter/Space activate, Escape leaves, other keys are ignored', () => {
  expect(treeKeyNav(items, 'team:be', 'Enter')).toEqual({ type: 'activate', key: 'team:be' })
  expect(treeKeyNav(items, 'team:be', ' ')).toEqual({ type: 'activate', key: 'team:be' })
  expect(treeKeyNav(items, 'team:be', 'Escape')).toEqual({ type: 'escape' })
  expect(treeKeyNav(items, 'team:be', 'a')).toEqual({ type: 'none' })
})

test('an unknown or missing focus key starts at the first item; an empty tree does nothing', () => {
  expect(treeKeyNav(items, undefined, 'ArrowDown')).toEqual({ type: 'focus', key: 'team:be' })
  expect(treeKeyNav(items, 'gone', 'Enter')).toEqual({ type: 'activate', key: 'orchestrator' })
  expect(treeKeyNav([], 'x', 'ArrowDown')).toEqual({ type: 'none' })
})

test('worker nodes sit at level 4 under their member, a "+n more" node after them; ArrowRight/Left walk into and out of them', () => {
  const drawn = new Map([['member:be:dev', { nodes: [{ key: 'fmt' }, { key: 'lint' }], moreRunning: 2 }]])
  const withWorkers = mappedTreeItems([{ key: 'be', members: [{ key: 'dev' }, { key: 'qa' }] }], 'orchestrator', drawn)
  expect(withWorkers.map(i => [i.key, i.level])).toEqual([
    ['orchestrator', 1], ['team:be', 2], ['member:be:dev', 3], ['worker:be:dev:fmt', 4], ['worker:be:dev:lint', 4], ['workermore:be:dev', 4], ['member:be:qa', 3],
  ])
  expect(treeKeyNav(withWorkers, 'member:be:dev', 'ArrowRight')).toEqual({ type: 'focus', key: 'worker:be:dev:fmt' })
  expect(treeKeyNav(withWorkers, 'worker:be:dev:lint', 'ArrowLeft')).toEqual({ type: 'focus', key: 'member:be:dev' })
  expect(treeKeyNav(withWorkers, 'workermore:be:dev', 'ArrowDown')).toEqual({ type: 'focus', key: 'member:be:qa' })
  // a member without drawn workers is still a leaf
  expect(treeKeyNav(withWorkers, 'member:be:qa', 'ArrowRight')).toEqual({ type: 'none' })
})
