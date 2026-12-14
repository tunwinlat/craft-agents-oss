/**
 * Renderer CSP — media-src guard (#30).
 *
 * MarkdownVideoBlock plays local videos from `blob:` object URLs. Without an
 * explicit `media-src`, media falls back to `default-src 'self'`, which does
 * not match `blob:` in Chromium, so the video is refused on desktop.
 *
 * Every renderer entry point that mounts the shared Markdown renderer must
 * allow `'self'` and `blob:` media, and must NOT open media to arbitrary
 * remote origins (that policy is decided separately).
 */
import { describe, expect, it } from 'bun:test'
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'

const RENDERER_DIR = join(import.meta.dir, '..')

/** Entry points that mount the shared Markdown renderer (and so MarkdownVideoBlock). */
const MARKDOWN_ENTRY_POINTS = ['index.html', 'playground.html', 'crafty.html']

/** Entry points that do not render chat markdown. */
const NON_MARKDOWN_ENTRY_POINTS = ['browser-toolbar.html', 'browser-empty-state.html']

function readCsp(file: string): string {
  const html = readFileSync(join(RENDERER_DIR, file), 'utf8')
  const meta = html.match(/<meta\s+http-equiv=["']Content-Security-Policy["']\s+content=(["'])([\s\S]*?)\1/i)
  if (!meta) throw new Error(`${file}: no Content-Security-Policy meta tag`)
  return meta[2]!
}

function parseCsp(policy: string): Map<string, string[]> {
  const directives = new Map<string, string[]>()
  for (const raw of policy.split(';')) {
    const [name, ...sources] = raw.trim().split(/\s+/).filter(Boolean)
    if (!name) continue
    const key = name.toLowerCase()
    // Per CSP spec, only the first occurrence of a directive counts.
    if (!directives.has(key)) directives.set(key, sources)
  }
  return directives
}

describe('renderer CSP media-src', () => {
  it('classifies every renderer HTML entry point', () => {
    const htmlFiles = readdirSync(RENDERER_DIR).filter(f => f.endsWith('.html')).sort()
    expect(htmlFiles).toEqual([...MARKDOWN_ENTRY_POINTS, ...NON_MARKDOWN_ENTRY_POINTS].sort())
  })

  for (const file of MARKDOWN_ENTRY_POINTS) {
    describe(file, () => {
      const directives = parseCsp(readCsp(file))
      const mediaSrc = directives.get('media-src')

      it('declares media-src', () => {
        expect(mediaSrc).toBeDefined()
      })

      it("allows 'self' and blob:", () => {
        expect(mediaSrc).toContain("'self'")
        expect(mediaSrc).toContain('blob:')
      })

      it('does not allow arbitrary remote origins', () => {
        for (const forbidden of ['https:', 'http:', '*', 'data:']) {
          expect(mediaSrc).not.toContain(forbidden)
        }
        for (const source of mediaSrc ?? []) {
          expect(source).not.toMatch(/^(https?:\/\/)?\*/)
        }
      })
    })
  }
})
