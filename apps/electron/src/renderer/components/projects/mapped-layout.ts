/**
 * Pure tidy-tree layout for the Mapped view (docs/design/project-orchestration.md §8).
 * No React, no DOM: unit-tested in __tests__/mapped-layout.test.ts.
 *
 * Input: the tree shape with a measured/known size per node, an orientation and the gaps.
 * Output: a position per node, one connector path per parent→child edge, and the canvas size.
 *
 * Algorithm ("subtree extent" layout, a simplified Reingold–Tilford):
 *  - Work in two abstract axes. `depth` runs from root to leaves, `breadth` is across siblings.
 *    Vertical (top-down): depth = y, breadth = x. Horizontal (left-to-right): depth = x, breadth = y.
 *  - A leaf occupies its own breadth. An inner node occupies max(its own breadth, the sum of its
 *    children's extents + sibling gaps); its children sit side by side inside that extent, and the
 *    parent is centred over the span of its first and last child (clamped into its own extent so a
 *    wide parent over narrow children never overlaps a neighbouring subtree).
 *  - Sibling subtrees therefore never overlap, whatever their size (nodes may have different sizes,
 *    e.g. a card with its history expanded).
 *  - Levels are aligned: every node of depth d starts at the same depth coordinate, after the
 *    tallest node of depth d-1 plus the level gap. A parent's connector starts at its own edge.
 *
 * Connectors are orthogonal "bus" paths with rounded corners: parent anchor → trunk → a bus line
 * shared by all siblings (half a level gap before the children) → each child's anchor.
 */

export type LayoutOrientation = 'vertical' | 'horizontal'

export interface LayoutInputNode {
  id: string
  /** Rendered size in px (cards have a computed, not measured, height: see `mappedNodeHeight`) */
  width: number
  height: number
  children?: readonly LayoutInputNode[]
}

export interface LayoutOptions {
  orientation: LayoutOrientation
  /** Space between sibling subtrees, along the breadth axis */
  siblingGap: number
  /** Space between a level and the next one, along the depth axis (the bus line sits in the middle) */
  levelGap: number
  /** Space around the whole tree */
  padding: number
  /** Max corner radius of connectors */
  cornerRadius?: number
}

export interface Point { x: number; y: number }

export interface PositionedNode {
  id: string
  parentId?: string
  depth: number
  /** Top-left corner */
  x: number
  y: number
  width: number
  height: number
}

export interface LayoutEdge {
  /** Child id: an edge is identified by the node it leads into */
  id: string
  from: string
  to: string
  /** Anchor on the parent (bottom-centre / right-middle) */
  start: Point
  /** Anchor on the child (top-centre / left-middle) */
  end: Point
  /** SVG path data */
  d: string
}

export interface TreeLayout {
  /** Pre-order: a parent precedes its children, siblings keep their input order */
  nodes: PositionedNode[]
  edges: LayoutEdge[]
  width: number
  height: number
}

// ── Node card metrics (shared by the view and the layout tests) ─────────────

export const MAPPED_NODE_WIDTH = 248
/** Card with its history collapsed: 1px border + 10px padding on both sides + 20 (name) + 20 (state) + 24 (task) + 2×2 gaps */
export const MAPPED_NODE_COLLAPSED_HEIGHT = 90
/** History panel pieces, all fixed-height single lines (text is truncated, never wrapped) */
export const MAPPED_HISTORY_PAD = 8
export const MAPPED_HISTORY_HEADER = 20
export const MAPPED_HISTORY_ROW = 24
export const MAPPED_HISTORY_MORE = 20

/**
 * The height of a card is a pure function of its content, so the layout needs no DOM measurement
 * (deterministic, SSR-testable, no resize feedback loop). Expanding the history grows the card, and
 * the layout makes room for it: siblings and the next level shift instead of being overlapped.
 */
export function mappedNodeHeight(recentCount: number, moreTasks: number, expanded: boolean, extraRows = 0): number {
  const base = MAPPED_NODE_COLLAPSED_HEIGHT + extraRows * MAPPED_EXTRA_ROW
  if (!expanded || recentCount <= 0) return base
  return base + MAPPED_HISTORY_PAD + MAPPED_HISTORY_HEADER
    + recentCount * MAPPED_HISTORY_ROW + (moreTasks > 0 ? MAPPED_HISTORY_MORE : 0)
}

/**
 * One fixed-height line under the task line: the cost, and on a member the workers' summary chip
 * (a card has this row when it has either). 20px of content plus the 2px gap.
 */
export const MAPPED_EXTRA_ROW = 22
/** The "+n more" node behind a member's first six running workers */
export const MAPPED_MORE_NODE_HEIGHT = 36

// ── Layout ───────────────────────────────────────────────────────────────────

interface Placed {
  node: LayoutInputNode
  parent?: Placed
  depth: number
  children: Placed[]
  /** Breadth/depth size of the node itself */
  breadth: number
  span: number
  /** Breadth extent reserved for the whole subtree */
  extent: number
  /** Breadth-axis coordinate of the node's centre, relative to the subtree box start; set in pass 2 */
  center: number
  /** Absolute coordinates, set in pass 3 */
  breadthStart: number
  depthStart: number
}

export function layoutTree(root: LayoutInputNode, options: LayoutOptions): TreeLayout {
  const { orientation, siblingGap, levelGap, padding } = options
  const vertical = orientation === 'vertical'
  const sizeOf = (n: LayoutInputNode) => (vertical ? { breadth: n.width, span: n.height } : { breadth: n.height, span: n.width })

  // Pass 1: build the tree, compute subtree extents (post-order)
  const order: Placed[] = []
  const build = (node: LayoutInputNode, parent: Placed | undefined, depth: number): Placed => {
    const { breadth, span } = sizeOf(node)
    const placed: Placed = { node, parent, depth, children: [], breadth, span, extent: 0, center: 0, breadthStart: 0, depthStart: 0 }
    order.push(placed)
    for (const child of node.children ?? []) placed.children.push(build(child, placed, depth + 1))
    const kids = placed.children
    const childrenTotal = kids.reduce((sum, k) => sum + k.extent, 0) + siblingGap * Math.max(0, kids.length - 1)
    placed.extent = Math.max(breadth, childrenTotal)
    return placed
  }
  const rootPlaced = build(root, undefined, 0)

  // Pass 2: centre of every node relative to its own subtree box (pre-order: boxes are placed top-down)
  const boxStart = new Map<Placed, number>([[rootPlaced, 0]])
  for (const p of order) {
    const start = boxStart.get(p)!
    if (p.children.length === 0) {
      p.center = start + p.extent / 2
      continue
    }
    const childrenTotal = p.children.reduce((sum, k) => sum + k.extent, 0) + siblingGap * (p.children.length - 1)
    let cursor = start + (p.extent - childrenTotal) / 2
    for (const k of p.children) {
      boxStart.set(k, cursor)
      cursor += k.extent + siblingGap
    }
  }
  // Parents are centred over their children, which needs the children's centres first: post-order
  for (let i = order.length - 1; i >= 0; i--) {
    const p = order[i]!
    if (p.children.length === 0) continue
    const first = p.children[0]!
    const last = p.children[p.children.length - 1]!
    const mid = (first.center + last.center) / 2
    const lo = boxStart.get(p)! + p.breadth / 2
    const hi = boxStart.get(p)! + p.extent - p.breadth / 2
    p.center = Math.min(hi, Math.max(lo, mid))
  }

  // Pass 3: absolute coordinates; levels are aligned along the depth axis
  const levelSpan: number[] = []
  for (const p of order) levelSpan[p.depth] = Math.max(levelSpan[p.depth] ?? 0, p.span)
  const levelStart: number[] = []
  let at = padding
  for (let d = 0; d < levelSpan.length; d++) {
    levelStart[d] = at
    at += levelSpan[d]! + levelGap
  }
  const depthTotal = at - levelGap + padding
  const breadthTotal = rootPlaced.extent + padding * 2

  for (const p of order) {
    p.breadthStart = padding + p.center - p.breadth / 2
    p.depthStart = levelStart[p.depth]!
  }

  const toXY = (depthCoord: number, breadthCoord: number): Point => (vertical ? { x: breadthCoord, y: depthCoord } : { x: depthCoord, y: breadthCoord })
  const nodes: PositionedNode[] = order.map(p => {
    const topLeft = toXY(p.depthStart, p.breadthStart)
    return { id: p.node.id, ...(p.parent ? { parentId: p.parent.node.id } : {}), depth: p.depth, x: topLeft.x, y: topLeft.y, width: p.node.width, height: p.node.height }
  })

  const radius = options.cornerRadius ?? 8
  const edges: LayoutEdge[] = []
  for (const p of order) {
    const parent = p.parent
    if (!parent) continue
    const pc = parent.breadthStart + parent.breadth / 2
    const cc = p.breadthStart + p.breadth / 2
    const startDepth = parent.depthStart + parent.span
    const endDepth = p.depthStart
    const busDepth = endDepth - levelGap / 2
    edges.push({
      id: p.node.id,
      from: parent.node.id,
      to: p.node.id,
      start: toXY(startDepth, pc),
      end: toXY(endDepth, cc),
      d: elbowPath(startDepth, pc, endDepth, cc, busDepth, radius, toXY),
    })
  }

  const size = toXY(depthTotal, breadthTotal)
  return { nodes, edges, width: size.x, height: size.y }
}

function num(n: number): string {
  return String(Math.round(n * 100) / 100)
}

/** Rounded orthogonal connector in (depth, breadth) space, emitted in x/y through `toXY`. */
function elbowPath(
  d0: number, b0: number, d1: number, b1: number, bus: number, radius: number,
  toXY: (depth: number, breadth: number) => Point,
): string {
  const pt = (d: number, b: number) => { const p = toXY(d, b); return `${num(p.x)} ${num(p.y)}` }
  if (Math.abs(b1 - b0) < 0.5) return `M ${pt(d0, b0)} L ${pt(d1, b1)}`
  const dir = b1 > b0 ? 1 : -1
  const r = Math.max(0, Math.min(radius, Math.abs(b1 - b0) / 2, bus - d0, d1 - bus))
  return [
    `M ${pt(d0, b0)}`,
    `L ${pt(bus - r, b0)}`,
    `Q ${pt(bus, b0)} ${pt(bus, b0 + dir * r)}`,
    `L ${pt(bus, b1 - dir * r)}`,
    `Q ${pt(bus, b1)} ${pt(bus + r, b1)}`,
    `L ${pt(d1, b1)}`,
  ].join(' ')
}

// ── Mapped tree → layout input ───────────────────────────────────────────────

export const MAPPED_ORCHESTRATOR_ID = 'orchestrator'
export const mappedTeamId = (teamKey: string) => `team:${teamKey}`
export const mappedMemberId = (teamKey: string, memberKey: string) => `member:${teamKey}:${memberKey}`
export const mappedWorkerId = (teamKey: string, memberKey: string, workerKey: string) => `worker:${teamKey}:${memberKey}:${workerKey}`
/** The "+n more running workers" node of a member */
export const mappedWorkerMoreId = (teamKey: string, memberKey: string) => `workermore:${teamKey}:${memberKey}`

type SizedNode = { recent: readonly unknown[]; moreTasks: number; cost?: unknown }
type SizedMember = SizedNode & { key: string; workers?: ReadonlyArray<unknown> }

/** The worker nodes of one member that are drawn (see `visibleWorkers`), keyed by the member's layout id */
export interface DrawnWorkers {
  nodes: ReadonlyArray<SizedNode & { key: string }>
  moreRunning: number
}

/** Whether a card has the extra line (cost, and on members the workers' chip) */
export const hasExtraRow = (n: { cost?: unknown; workers?: ReadonlyArray<unknown> }): boolean => !!n.cost || (n.workers?.length ?? 0) > 0

/**
 * Orchestrator → teams → members → workers as layout input. `expanded` holds the ids whose history
 * panel is open; those cards are taller. `drawn` (by member layout id) lists the workers to draw
 * under a member; without it members are leaves. Ids match the tree-keynav keys and the `data-key`
 * of each treeitem.
 */
export function mappedLayoutInput(
  teams: ReadonlyArray<SizedNode & { key: string; members: ReadonlyArray<SizedMember> }>,
  expanded: ReadonlySet<string>,
  drawn: ReadonlyMap<string, DrawnWorkers> = new Map(),
): LayoutInputNode {
  const sized = (id: string, n: SizedNode & { workers?: ReadonlyArray<unknown> }, children?: LayoutInputNode[]): LayoutInputNode => ({
    id, width: MAPPED_NODE_WIDTH, height: mappedNodeHeight(n.recent.length, n.moreTasks, expanded.has(id), hasExtraRow(n) ? 1 : 0), ...(children?.length ? { children } : {}),
  })
  const memberNode = (teamKey: string, m: SizedMember): LayoutInputNode => {
    const id = mappedMemberId(teamKey, m.key)
    const d = drawn.get(id)
    const kids: LayoutInputNode[] = (d?.nodes ?? []).map(w => sized(mappedWorkerId(teamKey, m.key, w.key), w))
    if (d && d.moreRunning > 0) kids.push({ id: mappedWorkerMoreId(teamKey, m.key), width: MAPPED_NODE_WIDTH, height: MAPPED_MORE_NODE_HEIGHT })
    return sized(id, m, kids)
  }
  return {
    id: MAPPED_ORCHESTRATOR_ID,
    width: MAPPED_NODE_WIDTH,
    height: MAPPED_NODE_COLLAPSED_HEIGHT,
    children: teams.map(team => sized(mappedTeamId(team.key), team, team.members.map(m => memberNode(team.key, m)))),
  }
}
