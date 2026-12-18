import { describe, expect, it } from 'bun:test'
import {
  layoutTree, mappedLayoutInput, mappedMemberId, mappedNodeHeight, mappedTeamId, mappedWorkerId, mappedWorkerMoreId,
  MAPPED_EXTRA_ROW, MAPPED_MORE_NODE_HEIGHT, MAPPED_NODE_COLLAPSED_HEIGHT, MAPPED_NODE_WIDTH, MAPPED_ORCHESTRATOR_ID,
  type LayoutInputNode, type LayoutOptions, type PositionedNode, type TreeLayout,
} from '../mapped-layout'

const W = 100
const H = 40
const leaf = (id: string, width = W, height = H): LayoutInputNode => ({ id, width, height })
const node = (id: string, children: LayoutInputNode[], width = W, height = H): LayoutInputNode => ({ id, width, height, children })
const opts = (orientation: LayoutOptions['orientation']): LayoutOptions => ({ orientation, siblingGap: 10, levelGap: 40, padding: 5 })

const at = (layout: TreeLayout, id: string): PositionedNode => layout.nodes.find(n => n.id === id)!
const overlaps = (a: PositionedNode, b: PositionedNode) =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height

/** Ids of the subtree rooted at `id` */
function subtreeIds(root: LayoutInputNode, id: string): string[] {
  const find = (n: LayoutInputNode): LayoutInputNode | undefined => (n.id === id ? n : n.children?.map(find).find(Boolean))
  const out: string[] = []
  const walk = (n: LayoutInputNode) => { out.push(n.id); n.children?.forEach(walk) }
  const start = find(root)
  if (start) walk(start)
  return out
}

const tree = node('orch', [
  node('t1', [leaf('m1'), leaf('m2'), leaf('m3')]),
  node('t2', []),
  node('t3', [leaf('m4')]),
])

describe('layoutTree', () => {
  it('a single root is one node, no edges, sized by the padding', () => {
    const l = layoutTree(leaf('orch'), opts('vertical'))
    expect(l.nodes).toEqual([{ id: 'orch', depth: 0, x: 5, y: 5, width: W, height: H }])
    expect(l.edges).toEqual([])
    expect(l.width).toBe(W + 10)
    expect(l.height).toBe(H + 10)
  })

  for (const orientation of ['vertical', 'horizontal'] as const) {
    describe(orientation, () => {
      const vertical = orientation === 'vertical'
      const l = layoutTree(tree, opts(orientation))

      it('lists nodes in pre-order, one per input node', () => {
        expect(l.nodes.map(n => n.id)).toEqual(['orch', 't1', 'm1', 'm2', 'm3', 't2', 't3', 'm4'])
        expect(l.nodes.map(n => n.depth)).toEqual([0, 1, 2, 2, 2, 1, 1, 2])
        expect(at(l, 't1').parentId).toBe('orch')
        expect(at(l, 'm4').parentId).toBe('t3')
        expect(at(l, 'orch').parentId).toBeUndefined()
      })

      it('never overlaps two nodes', () => {
        for (const a of l.nodes) for (const b of l.nodes) if (a !== b) expect(overlaps(a, b)).toBe(false)
      })

      it('keeps sibling subtrees apart along the breadth axis', () => {
        const axis = vertical ? 'x' : 'y'
        const size = vertical ? 'width' : 'height'
        const t1 = subtreeIds(tree, 't1').map(id => at(l, id))
        const t2 = subtreeIds(tree, 't2').map(id => at(l, id))
        const t3 = subtreeIds(tree, 't3').map(id => at(l, id))
        const hi = (ns: PositionedNode[]) => Math.max(...ns.map(n => n[axis] + n[size]))
        const lo = (ns: PositionedNode[]) => Math.min(...ns.map(n => n[axis]))
        expect(lo(t2)).toBeGreaterThanOrEqual(hi(t1) + 10)
        expect(lo(t3)).toBeGreaterThanOrEqual(hi(t2) + 10)
      })

      it('puts a level on one depth coordinate, after the previous level plus the gap', () => {
        const depthAxis = vertical ? 'y' : 'x'
        const depthSize = vertical ? 'height' : 'width'
        for (const d of [0, 1, 2]) {
          const level = l.nodes.filter(n => n.depth === d)
          expect(new Set(level.map(n => n[depthAxis])).size).toBe(1)
        }
        expect(at(l, 't1')[depthAxis]).toBe(at(l, 'orch')[depthAxis] + at(l, 'orch')[depthSize] + 40)
        expect(at(l, 'm1')[depthAxis]).toBe(at(l, 't1')[depthAxis] + at(l, 't1')[depthSize] + 40)
      })

      it('centres a parent over its first and last child', () => {
        const c = (n: PositionedNode) => (vertical ? n.x + n.width / 2 : n.y + n.height / 2)
        expect(c(at(l, 't1'))).toBe(c(at(l, 'm2')))
        expect(c(at(l, 't1'))).toBe((c(at(l, 'm1')) + c(at(l, 'm3'))) / 2)
        expect(c(at(l, 'orch'))).toBe((c(at(l, 't1')) + c(at(l, 't3'))) / 2)
        expect(c(at(l, 't3'))).toBe(c(at(l, 'm4')))
      })

      it('fits every node inside the canvas, padding included', () => {
        for (const n of l.nodes) {
          expect(n.x).toBeGreaterThanOrEqual(5)
          expect(n.y).toBeGreaterThanOrEqual(5)
          expect(n.x + n.width).toBeLessThanOrEqual(l.width - 5)
          expect(n.y + n.height).toBeLessThanOrEqual(l.height - 5)
        }
        // tight on the depth axis: the last level ends at the canvas edge minus the padding
        const depthEnd = Math.max(...l.nodes.map(n => (vertical ? n.y + n.height : n.x + n.width)))
        expect(depthEnd).toBe((vertical ? l.height : l.width) - 5)
      })

      it('connects every parent anchor to its child anchor', () => {
        expect(l.edges.map(e => e.id)).toEqual(['t1', 'm1', 'm2', 'm3', 't2', 't3', 'm4'])
        for (const e of l.edges) {
          const p = at(l, e.from)
          const c = at(l, e.to)
          expect(c.parentId).toBe(e.from)
          if (vertical) {
            expect(e.start).toEqual({ x: p.x + p.width / 2, y: p.y + p.height })
            expect(e.end).toEqual({ x: c.x + c.width / 2, y: c.y })
          } else {
            expect(e.start).toEqual({ x: p.x + p.width, y: p.y + p.height / 2 })
            expect(e.end).toEqual({ x: c.x, y: c.y + c.height / 2 })
          }
          // the path begins at the parent anchor and ends on the child anchor
          const nums = e.d.match(/-?\d+(?:\.\d+)?/g)!.map(Number)
          expect(nums.slice(0, 2)).toEqual([e.start.x, e.start.y])
          expect(nums.slice(-2)).toEqual([e.end.x, e.end.y])
        }
      })

      it('shares one bus line between siblings (all edges of a parent bend at the same depth)', () => {
        const bends = (id: string) => {
          const e = l.edges.find(x => x.id === id)!
          // the first Q control point is the corner on the bus
          const q = /Q (-?[\d.]+) (-?[\d.]+)/.exec(e.d)
          return q ? Number(vertical ? q[2] : q[1]) : undefined
        }
        expect(bends('m1')).toBeDefined()
        expect(bends('m1')).toBe(bends('m3'))
        expect(bends('m1')).toBe(at(l, 'm1')[vertical ? 'y' : 'x'] - 20)
      })

      it('is deterministic: same input, same output', () => {
        expect(JSON.stringify(layoutTree(tree, opts(orientation)))).toBe(JSON.stringify(l))
      })
    })
  }

  it('draws a straight line when parent and only child share the centre line', () => {
    const l = layoutTree(node('a', [leaf('b')]), opts('vertical'))
    expect(l.edges[0]!.d).toBe(`M ${W / 2 + 5} ${H + 5} L ${W / 2 + 5} ${H + 5 + 40}`)
  })

  it('swapping the orientation transposes the breadth/depth roles', () => {
    const v = layoutTree(tree, opts('vertical'))
    const h = layoutTree(tree, opts('horizontal'))
    // vertical: levels go down, siblings spread left→right; horizontal: levels go right, siblings stack top→bottom
    expect(at(v, 't1').y).toBeGreaterThan(at(v, 'orch').y)
    expect(at(v, 'm2').x).toBeGreaterThan(at(v, 'm1').x)
    expect(at(v, 'm2').y).toBe(at(v, 'm1').y)
    expect(at(h, 't1').x).toBeGreaterThan(at(h, 'orch').x)
    expect(at(h, 'm2').y).toBeGreaterThan(at(h, 'm1').y)
    expect(at(h, 'm2').x).toBe(at(h, 'm1').x)
  })

  it('handles variable sizes: a taller card pushes the next level and its siblings away', () => {
    const base = node('orch', [node('t1', [leaf('m1')]), node('t2', [leaf('m2')])])
    const tall = node('orch', [node('t1', [leaf('m1')], W, 200), node('t2', [leaf('m2')])])
    const a = layoutTree(base, opts('vertical'))
    const b = layoutTree(tall, opts('vertical'))
    // vertical: the team level is as tall as its tallest card, so members move down for everyone
    expect(at(b, 'm1').y).toBe(at(a, 'm1').y + 160)
    expect(at(b, 'm2').y).toBe(at(a, 'm2').y + 160)
    // horizontal: the taller card takes more of the breadth axis, siblings stay clear of it
    const h = layoutTree(tall, opts('horizontal'))
    const t1 = at(h, 't1')
    const t2 = at(h, 't2')
    expect(t2.y).toBeGreaterThanOrEqual(t1.y + 200 + 10 - 1)
    for (const x of h.nodes) for (const y of h.nodes) if (x !== y) expect(overlaps(x, y)).toBe(false)
  })

  it('a wide parent over narrow children does not push into its neighbour', () => {
    const wide = node('orch', [node('t1', [leaf('m1', 20)], 300), node('t2', [leaf('m2', 20)], 300)])
    const l = layoutTree(wide, opts('vertical'))
    for (const x of l.nodes) for (const y of l.nodes) if (x !== y) expect(overlaps(x, y)).toBe(false)
    expect(at(l, 'm1').x + 10).toBeCloseTo(at(l, 't1').x + 150, 5)
  })

  it('lays out a larger tree without overlap, in both orientations', () => {
    const teams = Array.from({ length: 6 }, (_, i) => node(`t${i}`, Array.from({ length: i % 4 }, (_, j) => leaf(`m${i}-${j}`, 90 + j * 7, 30 + i * 9)), 120, 50 + i * 5))
    const big = node('orch', teams)
    for (const orientation of ['vertical', 'horizontal'] as const) {
      const l = layoutTree(big, opts(orientation))
      expect(l.nodes).toHaveLength(1 + 6 + (0 + 1 + 2 + 3 + 0 + 1))
      for (const a of l.nodes) for (const b of l.nodes) if (a !== b) expect(overlaps(a, b)).toBe(false)
    }
  })
})

describe('mappedNodeHeight', () => {
  it('is fixed when collapsed, whatever the history', () => {
    expect(mappedNodeHeight(0, 0, false)).toBe(MAPPED_NODE_COLLAPSED_HEIGHT)
    expect(mappedNodeHeight(3, 5, false)).toBe(MAPPED_NODE_COLLAPSED_HEIGHT)
    expect(mappedNodeHeight(0, 0, true)).toBe(MAPPED_NODE_COLLAPSED_HEIGHT)
  })

  it('grows by the header, one row per task and a "more" line when there are more', () => {
    const one = mappedNodeHeight(1, 0, true)
    expect(one).toBeGreaterThan(MAPPED_NODE_COLLAPSED_HEIGHT)
    expect(mappedNodeHeight(3, 0, true) - one).toBe(2 * 24)
    expect(mappedNodeHeight(3, 2, true) - mappedNodeHeight(3, 0, true)).toBe(20)
  })
})

// ── Independent verification: fuzz + degenerate shapes + layout input ───────────

/** Small deterministic PRNG (mulberry32) so a failing seed is reproducible */
function rng(seed: number) {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function randomTree(seed: number): LayoutInputNode {
  const next = rng(seed)
  let n = 0
  const make = (depth: number): LayoutInputNode => {
    const kids = depth >= 3 ? 0 : Math.floor(next() * (depth === 0 ? 8 : 5)) // 0..7 teams, 0..4 members, no deeper
    return {
      id: `n${n++}`,
      width: 20 + Math.floor(next() * 300),
      height: 20 + Math.floor(next() * 260),
      ...(kids > 0 ? { children: Array.from({ length: kids }, () => make(depth + 1)) } : {}),
    }
  }
  return make(0)
}

const count = (n: LayoutInputNode): number => 1 + (n.children ?? []).reduce((s, c) => s + count(c), 0)

/** Axis-aligned segments of an edge path. Q control points are used as vertices: the curve lies inside that hull. */
function pathSegments(d: string): Array<[number, number, number, number]> {
  const nums = d.match(/-?\d+(?:\.\d+)?/g)!.map(Number)
  const pts: Array<[number, number]> = []
  for (let i = 0; i < nums.length; i += 2) pts.push([nums[i]!, nums[i + 1]!])
  return pts.slice(1).map((p, i) => [pts[i]![0], pts[i]![1], p[0], p[1]])
}

describe('layoutTree: randomised invariants (200 seeded trees, both orientations)', () => {
  for (const orientation of ['vertical', 'horizontal'] as const) {
    it(`${orientation}: no overlap, one edge per parent→child, canvas contains everything, connectors avoid unrelated cards, deterministic`, () => {
      for (let seed = 1; seed <= 200; seed++) {
        const input = randomTree(seed)
        const o = opts(orientation)
        const l = layoutTree(input, o)
        const ctx = `seed ${seed}`
        expect(l.nodes.length, ctx).toBe(count(input))
        expect(l.edges.length, ctx).toBe(count(input) - 1)
        expect(new Set(l.nodes.map(n => n.id)).size, ctx).toBe(l.nodes.length)
        for (let i = 0; i < l.nodes.length; i++) {
          const a = l.nodes[i]!
          expect(a.x >= o.padding && a.y >= o.padding && a.x + a.width <= l.width - o.padding && a.y + a.height <= l.height - o.padding, `${ctx} inside canvas ${a.id}`).toBe(true)
          for (let j = i + 1; j < l.nodes.length; j++) expect(overlaps(a, l.nodes[j]!), `${ctx} overlap ${a.id}/${l.nodes[j]!.id}`).toBe(false)
        }
        // every edge matches the input parent link
        const parentOf = new Map<string, string>()
        const walk = (n: LayoutInputNode) => n.children?.forEach(c => { parentOf.set(c.id, n.id); walk(c) })
        walk(input)
        for (const e of l.edges) expect(parentOf.get(e.to), `${ctx} edge ${e.id}`).toBe(e.from)
        // connectors never cut through a card other than their two ends (strict interior test)
        for (const e of l.edges) {
          for (const [x0, y0, x1, y1] of pathSegments(e.d)) {
            const sx0 = Math.min(x0, x1), sx1 = Math.max(x0, x1), sy0 = Math.min(y0, y1), sy1 = Math.max(y0, y1)
            for (const n of l.nodes) {
              if (n.id === e.from || n.id === e.to) continue
              const hit = sx0 < n.x + n.width && sx1 > n.x && sy0 < n.y + n.height && sy1 > n.y
              expect(hit, `${ctx} edge ${e.id} crosses ${n.id}`).toBe(false)
            }
          }
        }
        expect(JSON.stringify(layoutTree(randomTree(seed), o)), ctx).toBe(JSON.stringify(l))
      }
    })
  }
})

describe('layoutTree: degenerate shapes', () => {
  it('a very wide card (long name) widens its own breadth, nothing overlaps (vertical)', () => {
    const t = node('orch', [node('t1', [leaf('m1')], 900), leaf('t2')])
    const l = layoutTree(t, opts('vertical'))
    for (const a of l.nodes) for (const b of l.nodes) if (a !== b) expect(overlaps(a, b)).toBe(false)
    expect(at(l, 't2').x).toBeGreaterThanOrEqual(at(l, 't1').x + 900 + 10)
  })

  it('a team with zero members is a leaf with an edge to the root only', () => {
    const l = layoutTree(node('orch', [node('t1', [])]), opts('horizontal'))
    expect(l.edges.map(e => e.id)).toEqual(['t1'])
    expect(l.nodes.map(n => n.id)).toEqual(['orch', 't1'])
  })

  it('40 teams x 5 members lay out without overlap and in input order (both orientations)', () => {
    const big = node('orch', Array.from({ length: 40 }, (_, i) => node(`t${i}`, Array.from({ length: 5 }, (_, j) => leaf(`m${i}-${j}`)))))
    for (const orientation of ['vertical', 'horizontal'] as const) {
      const l = layoutTree(big, opts(orientation))
      expect(l.nodes).toHaveLength(1 + 40 + 200)
      expect(l.edges).toHaveLength(240)
      const axis = orientation === 'vertical' ? 'x' : 'y'
      const teamPos = Array.from({ length: 40 }, (_, i) => at(l, `t${i}`)[axis])
      expect([...teamPos].sort((a, b) => a - b)).toEqual(teamPos)
      for (let i = 0; i < l.nodes.length; i++) for (let j = i + 1; j < l.nodes.length; j++) if (overlaps(l.nodes[i]!, l.nodes[j]!)) throw new Error(`overlap ${l.nodes[i]!.id}/${l.nodes[j]!.id}`)
    }
  })

  it('zero gaps and zero padding still produce a valid, overlap-free layout and finite paths', () => {
    const l = layoutTree(tree, { orientation: 'vertical', siblingGap: 0, levelGap: 0, padding: 0 })
    for (const a of l.nodes) for (const b of l.nodes) if (a !== b) expect(overlaps(a, b)).toBe(false)
    for (const e of l.edges) expect(e.d).not.toMatch(/NaN|Infinity/)
  })
})

describe('mappedLayoutInput', () => {
  const sized = (key: string, recent: number, moreTasks: number, members: Array<{ key: string; recent: number; moreTasks: number }> = []) =>
    ({ key, recent: Array.from({ length: recent }), moreTasks, members: members.map(m => ({ key: m.key, recent: Array.from({ length: m.recent }), moreTasks: m.moreTasks })) })

  it('orchestrator alone: a lone root', () => {
    const input = mappedLayoutInput([], new Set())
    expect(input).toEqual({ id: MAPPED_ORCHESTRATOR_ID, width: MAPPED_NODE_WIDTH, height: MAPPED_NODE_COLLAPSED_HEIGHT, children: [] })
    expect(layoutTree(input, opts('horizontal')).edges).toEqual([])
  })

  it('ids match the tree-keynav / data-key scheme and only expanded cards grow', () => {
    const teams = [sized('backend', 3, 2, [{ key: 'dev', recent: 3, moreTasks: 0 }, { key: 'qa', recent: 1, moreTasks: 0 }]), sized('', 0, 0)]
    const input = mappedLayoutInput(teams, new Set([mappedMemberId('backend', 'dev')]))
    expect(input.children!.map(c => c.id)).toEqual(['team:backend', 'team:'])
    expect(input.children![0]!.children!.map(c => c.id)).toEqual(['member:backend:dev', 'member:backend:qa'])
    const [dev, qa] = input.children![0]!.children!
    expect(dev!.height).toBe(mappedNodeHeight(3, 0, true))
    expect(qa!.height).toBe(MAPPED_NODE_COLLAPSED_HEIGHT)
    expect(input.children![0]!.height).toBe(MAPPED_NODE_COLLAPSED_HEIGHT)
    expect(mappedTeamId('backend')).toBe('team:backend')
  })

  it('an expanded history never overlaps neighbours or the next level, in both orientations', () => {
    const teams = [
      sized('a', 3, 5, [{ key: 'm1', recent: 3, moreTasks: 4 }, { key: 'm2', recent: 1, moreTasks: 0 }]),
      sized('b', 1, 0, [{ key: 'm3', recent: 3, moreTasks: 0 }]),
      sized('c', 0, 0),
    ]
    const expanded = new Set(['team:a', 'member:a:m1', 'team:b', 'member:b:m3'])
    for (const orientation of ['vertical', 'horizontal'] as const) {
      const l = layoutTree(mappedLayoutInput(teams, expanded), { orientation, siblingGap: 20, levelGap: 64, padding: 16 })
      expect(l.nodes).toHaveLength(1 + 3 + 3)
      for (let i = 0; i < l.nodes.length; i++) for (let j = i + 1; j < l.nodes.length; j++) expect(overlaps(l.nodes[i]!, l.nodes[j]!)).toBe(false)
    }
  })
})

describe('worker nodes in the layout', () => {
  const card = (key: string, extra: Record<string, unknown> = {}) => ({ key, recent: [] as unknown[], moreTasks: 0, ...extra })
  const teams = [{ ...card('backend'), members: [{ ...card('dev', { workers: [{}] }), }, card('qa')] }]

  it('workers are children of their member, level 4, with a "+n more" leaf after them', () => {
    const drawn = new Map([[mappedMemberId('backend', 'dev'), { nodes: [card('fmt'), card('lint')], moreRunning: 3 }]])
    const input = mappedLayoutInput(teams, new Set(), drawn)
    const dev = input.children![0]!.children![0]!
    expect(dev.children!.map(c => c.id)).toEqual([mappedWorkerId('backend', 'dev', 'fmt'), mappedWorkerId('backend', 'dev', 'lint'), mappedWorkerMoreId('backend', 'dev')])
    expect(dev.children![2]!.height).toBe(MAPPED_MORE_NODE_HEIGHT)
    expect(input.children![0]!.children![1]!.children).toBeUndefined()
    const l = layoutTree(input, opts('horizontal'))
    const byId = new Map(l.nodes.map(n => [n.id, n]))
    expect(byId.get(mappedWorkerId('backend', 'dev', 'fmt'))!.depth).toBe(3)
    expect(byId.get(mappedWorkerMoreId('backend', 'dev'))!.parentId).toBe('member:backend:dev')
  })

  it('a card with a cost or a workers chip gets one extra row; others keep the collapsed height', () => {
    const withCost = [{ ...card('backend', { cost: {} }), members: [card('dev', { cost: {} }), card('qa')] }]
    const input = mappedLayoutInput(withCost, new Set())
    expect(input.children![0]!.height).toBe(MAPPED_NODE_COLLAPSED_HEIGHT + MAPPED_EXTRA_ROW)
    expect(input.children![0]!.children![0]!.height).toBe(MAPPED_NODE_COLLAPSED_HEIGHT + MAPPED_EXTRA_ROW)
    expect(input.children![0]!.children![1]!.height).toBe(MAPPED_NODE_COLLAPSED_HEIGHT)
    // a member with workers but no cost data still has the chip row
    const chipOnly = mappedLayoutInput(teams, new Set())
    expect(chipOnly.children![0]!.children![0]!.height).toBe(MAPPED_NODE_COLLAPSED_HEIGHT + MAPPED_EXTRA_ROW)
    expect(mappedNodeHeight(2, 0, true, 1)).toBe(mappedNodeHeight(2, 0, true) + MAPPED_EXTRA_ROW)
  })

  it('no worker overlaps a sibling subtree, in both orientations', () => {
    const wide = [{ ...card('backend'), members: [card('dev'), card('qa'), card('ops')] }]
    const drawn = new Map([
      [mappedMemberId('backend', 'dev'), { nodes: [card('a'), card('b'), card('c')], moreRunning: 0 }],
      [mappedMemberId('backend', 'qa'), { nodes: [card('d')], moreRunning: 2 }],
    ])
    for (const orientation of ['horizontal', 'vertical'] as const) {
      const l = layoutTree(mappedLayoutInput(wide, new Set(), drawn), opts(orientation))
      for (let i = 0; i < l.nodes.length; i++) for (let j = i + 1; j < l.nodes.length; j++) {
        const a = l.nodes[i]!, b = l.nodes[j]!
        const overlap = a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
        expect(overlap).toBe(false)
      }
    }
  })
})
