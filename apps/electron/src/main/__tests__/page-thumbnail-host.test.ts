import { describe, it, expect } from 'bun:test'
import { runInNewContext } from 'vm'
import {
  buildThumbnailHostHtml,
  escapeSrcdocAttribute,
  sandboxForKind,
  THUMB_LOGICAL_WIDTH,
} from '../page-thumbnail-host'

const window_ = () => ({ postMessage: () => {} })

describe('page-thumbnail-host', () => {
  it('applies the same sandbox rule as PageFrame', () => {
    expect(sandboxForKind('static')).toBe('')
    expect(sandboxForKind('interactive')).toBe('allow-scripts allow-forms')
    expect(sandboxForKind('live')).toBe('allow-scripts allow-forms')
    // Never same-origin (the whole opaque-origin guarantee).
    expect(sandboxForKind('interactive')).not.toContain('allow-same-origin')
  })

  it('escapes content for safe srcdoc embedding', () => {
    const escaped = escapeSrcdocAttribute('<img src="x" onerror=\'a&b\'>')
    expect(escaped).not.toContain('"')
    expect(escaped).not.toContain('<img')
    expect(escaped).toContain('&quot;')
    expect(escaped).toContain('&lt;img')
    expect(escaped).toContain('&amp;')
  })

  it('embeds the page content as an escaped srcdoc iframe with the kind sandbox', () => {
    const html = buildThumbnailHostHtml({
      content: '<h1>Hello "world"</h1>',
      slug: 'demo',
      kind: 'interactive',
      snapshot: null,
    })
    expect(html).toContain(`width: ${THUMB_LOGICAL_WIDTH}px`)
    expect(html).toContain('sandbox="allow-scripts allow-forms"')
    // Raw content must not appear unescaped in the host doc.
    expect(html).not.toContain('<h1>Hello')
    expect(html).toContain('&lt;h1&gt;Hello &quot;world&quot;')
  })

  it('delivers the data snapshot via the bridge init message, accepting both protocols', () => {
    const snapshot = { version: 1 as const, generatedAt: 5, kv: { total: 42 }, series: {} }
    const html = buildThumbnailHostHtml({ content: '<p>x</p>', slug: 's', kind: 'live', snapshot })
    expect(html).toContain('muskeg-pages/v1')
    expect(html).toContain('craft-pages/v1')
    expect(html).toContain("type: 'init'")
    expect(html).toContain('"total":42')
  })

  it('neutralizes a </script> sequence inside snapshot data', () => {
    const snapshot = { version: 1 as const, generatedAt: 1, kv: { x: '</script><script>alert(1)' }, series: {} }
    const html = buildThumbnailHostHtml({ content: '<p>x</p>', slug: 's', kind: 'live', snapshot })
    expect(html).not.toContain('</script><script>alert(1)')
    expect(html).toContain('<\\/script>')
  })

  it('static pages still embed content (no scripts, snapshot irrelevant)', () => {
    const html = buildThumbnailHostHtml({ content: '<p>static</p>', slug: 's', kind: 'static', snapshot: null })
    expect(html).toContain('sandbox=""')
    expect(html).toContain('&lt;p&gt;static&lt;/p&gt;')
  })
  /** Run the host doc's inline script against a fake frame; returns what the frame was sent. */
  function runHostScript() {
    const html = buildThumbnailHostHtml({ content: '<p>x</p>', slug: 's', kind: 'live', snapshot: null })
    const script = html.match(/<script>([\s\S]*?)<\/script>/)![1]!
    const sent: Array<{ protocol: string; type: string }> = []
    const listeners: Record<string, Array<(e: any) => void>> = {}
    const contentWindow = { postMessage: (m: any) => sent.push(m) }
    const frame: any = {
      contentWindow,
      addEventListener: (t: string, fn: (e: any) => void) => (listeners[t] ??= []).push(fn),
    }
    runInNewContext(script, {
      document: { getElementById: () => frame },
      window: { addEventListener: (t: string, fn: (e: any) => void) => (listeners[t] ??= []).push(fn) },
    })
    const fire = (t: string, e: any = {}) => (listeners[t] ?? []).forEach(fn => fn(e))
    return { sent, fire, contentWindow, frame }
  }

  it('answers `ready` in the protocol the page used, ignores unknown protocols', () => {
    for (const protocol of ['muskeg-pages/v1', 'craft-pages/v1']) {
      const { sent, fire, contentWindow } = runHostScript()
      fire('message', { source: contentWindow, data: { protocol, type: 'ready' } })
      expect(sent.map(m => [m.protocol, m.type])).toEqual([[protocol, 'init']])
    }
    const { sent, fire, contentWindow } = runHostScript()
    for (const protocol of ['muskeg-pages/v2', 'craft-pages/v0', 'MUSKEG-PAGES/V1', undefined]) {
      fire('message', { source: contentWindow, data: { protocol, type: 'ready' } })
    }
    fire('message', { source: contentWindow, data: { protocol: 'muskeg-pages/v1', type: 'other' } })
    expect(sent).toEqual([])
  })

  it('uses the legacy protocol for the on-load init until the page speaks', () => {
    const { sent, fire, contentWindow } = runHostScript()
    fire('load')
    expect(sent.map(m => m.protocol)).toEqual(['craft-pages/v1'])
    fire('message', { source: contentWindow, data: { protocol: 'muskeg-pages/v1', type: 'ready' } })
    expect(sent.map(m => m.protocol)).toEqual(['craft-pages/v1', 'muskeg-pages/v1'])
  })

  it('resets to the legacy protocol when the frame loads a new document', () => {
    const { sent, fire, contentWindow } = runHostScript()
    fire('message', { source: contentWindow, data: { protocol: 'muskeg-pages/v1', type: 'ready' } })
    fire('load') // reload: previous document's protocol must not carry over
    expect(sent.map(m => m.protocol)).toEqual(['muskeg-pages/v1', 'craft-pages/v1'])
  })

  it('ignores messages whose source is not the preview frame', () => {
    const { sent, fire } = runHostScript()
    const other = { postMessage: () => {} }
    for (const source of [other, window_(), null, undefined]) {
      fire('message', { source, data: { protocol: 'muskeg-pages/v1', type: 'ready' } })
      fire('message', { source, data: { protocol: 'craft-pages/v1', type: 'ready' } })
    }
    expect(sent).toEqual([])
  })

  it('does not let a null source match a detached frame (no contentWindow)', () => {
    const { sent, fire, frame } = runHostScript()
    frame.contentWindow = null
    fire('message', { source: null, data: { protocol: 'muskeg-pages/v1', type: 'ready' } })
    expect(sent).toEqual([])
  })
})
