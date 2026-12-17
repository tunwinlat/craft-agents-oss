/**
 * Keyboard navigation for an always-expanded ARIA tree (WAI-ARIA tree pattern), as a pure reducer.
 * Unit-tested in __tests__/tree-keynav.test.ts.
 *
 *   ArrowDown / ArrowUp  next / previous item in display order
 *   ArrowRight           first child (no-op on a leaf)
 *   ArrowLeft            parent (no-op on the root)
 *   Home / End           first / last item
 *   Enter / Space        activate (open the node's latest session)
 *   Escape               leave the tree (focus returns to the view toggle)
 */

export interface TreeItem {
  key: string
  /** 1 = root */
  level: number
}

export type TreeKeyResult =
  | { type: 'focus'; key: string }
  | { type: 'activate'; key: string }
  | { type: 'escape' }
  | { type: 'none' }

export function parentKeyOf(items: readonly TreeItem[], index: number): string | undefined {
  const level = items[index]?.level ?? 1
  for (let i = index - 1; i >= 0; i--) if (items[i]!.level < level) return items[i]!.key
  return undefined
}

/** `items` are in display order (a parent precedes its children). `focusKey` falls back to the first item. */
export function treeKeyNav(items: readonly TreeItem[], focusKey: string | undefined, key: string): TreeKeyResult {
  if (items.length === 0) return { type: 'none' }
  const found = items.findIndex(i => i.key === focusKey)
  const index = found < 0 ? 0 : found
  const at = (i: number): TreeKeyResult => ({ type: 'focus', key: items[Math.min(items.length - 1, Math.max(0, i))]!.key })
  switch (key) {
    case 'ArrowDown':
      return index + 1 < items.length ? at(index + 1) : { type: 'none' }
    case 'ArrowUp':
      return index > 0 ? at(index - 1) : { type: 'none' }
    case 'Home':
      return at(0)
    case 'End':
      return at(items.length - 1)
    case 'ArrowRight': {
      const next = items[index + 1]
      return next && next.level > items[index]!.level ? at(index + 1) : { type: 'none' }
    }
    case 'ArrowLeft': {
      const parent = parentKeyOf(items, index)
      return parent ? { type: 'focus', key: parent } : { type: 'none' }
    }
    case 'Enter':
    case ' ':
      return { type: 'activate', key: items[index]!.key }
    case 'Escape':
      return { type: 'escape' }
    default:
      return { type: 'none' }
  }
}

/**
 * Flat display-order list for the Mapped tree: orchestrator, then each team followed by its members,
 * each member followed by the worker nodes drawn under it (`drawn`, by `member:<team>:<key>`; a
 * "+n more" node counts as one more item).
 */
export function mappedTreeItems(
  teams: ReadonlyArray<{ key: string; members: ReadonlyArray<{ key: string }> }>,
  orchestratorKey = 'orchestrator',
  drawn: ReadonlyMap<string, { nodes: ReadonlyArray<{ key: string }>; moreRunning: number }> = new Map(),
): TreeItem[] {
  const items: TreeItem[] = [{ key: orchestratorKey, level: 1 }]
  for (const t of teams) {
    items.push({ key: `team:${t.key}`, level: 2 })
    for (const m of t.members) {
      const memberKey = `member:${t.key}:${m.key}`
      items.push({ key: memberKey, level: 3 })
      const d = drawn.get(memberKey)
      if (!d) continue
      for (const w of d.nodes) items.push({ key: `worker:${t.key}:${m.key}:${w.key}`, level: 4 })
      if (d.moreRunning > 0) items.push({ key: `workermore:${t.key}:${m.key}`, level: 4 })
    }
  }
  return items
}
