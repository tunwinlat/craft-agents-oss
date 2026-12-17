import { describe, expect, it } from 'bun:test'
import {
  layoutTree, mappedNodeHeight, MAPPED_NODE_COLLAPSED_HEIGHT,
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
