import { describe, expect, it } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  CALLBACK_PAGE_HEADERS,
  CALLBACK_PAGE_SCRIPT,
  CALLBACK_PAGE_SCRIPT_HASH,
  CALLBACK_PAGE_STYLE_HASHES,
  callbackPageStyle,
  escapeHtml,
  generateCallbackPage,
} from '../callback-page'

// Untrusted values as they could arrive in ?error= / ?error_description=
const PAYLOADS = [
  '<script>alert(1)</script>',
  '</script><script>alert(1)</script>',
  '<img src=x onerror=alert(1)>',
  '"><svg onload=alert(1)>',
  "'><b>x</b>",
  'a&b',
]

/** Every <script> element's body in the page */
function scripts(html: string): string[] {
  return [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]!)
}

describe('generateCallbackPage escaping', () => {
  for (const payload of PAYLOADS) {
    it(`escapes the error detail: ${payload}`, () => {
      const html = generateCallbackPage({ title: 'Authorization Failed', isSuccess: false, errorDetail: payload })
      expect(html).not.toContain(payload)
      expect(html).toContain(escapeHtml(payload))
      // The only script is the fixed one, so nothing from the URL can run
      expect(scripts(html)).toEqual([CALLBACK_PAGE_SCRIPT])
      expect(html).not.toMatch(/<(img|svg|b)\b/i)
    })

    it(`escapes the title: ${payload}`, () => {
      const html = generateCallbackPage({ title: payload, isSuccess: false })
      expect(html).not.toContain(payload)
      expect(scripts(html)).toEqual([CALLBACK_PAGE_SCRIPT])
    })
  }

  it('escapeHtml covers the characters that matter in text and quoted attributes', () => {
    expect(escapeHtml(`<>"'&`)).toBe('&lt;&gt;&quot;&#39;&amp;')
  })
})

describe('generateCallbackPage deep link', () => {
  it("keeps a deep link that uses the app's scheme", () => {
    const html = generateCallbackPage({
      title: 'Authorization Complete',
      isSuccess: true,
      deeplinkUrl: 'muskeghub://allSessions/session/abc',
    })
    expect(html).toContain('data-deeplink="muskeghub://allSessions/session/abc"')
    expect(html).toContain('href="muskeghub://allSessions/session/abc"')
    expect(html).toContain('data-success="1"')
  })

  for (const url of ['javascript:alert(1)', 'https://example.com/', 'data:text/html,x', 'not a url']) {
    it(`drops a deep link with another scheme: ${url}`, () => {
      const html = generateCallbackPage({ title: 'Authorization Complete', isSuccess: true, deeplinkUrl: url })
      expect(html).not.toContain('data-deeplink="')
      expect(html).not.toContain('return-link"')
      expect(html).not.toContain(url)
    })
  }

  it('escapes quotes in an app deep link', () => {
    const html = generateCallbackPage({
      title: 'Authorization Complete',
      isSuccess: true,
      deeplinkUrl: 'muskeghub://allSessions/session/a"onmouseover="alert(1)',
    })
    expect(html).not.toContain('"onmouseover="')
    expect(scripts(html)).toEqual([CALLBACK_PAGE_SCRIPT])
  })

  it('never adds a deep link to a failure page', () => {
    const html = generateCallbackPage({
      title: 'Authorization Failed',
      isSuccess: false,
      deeplinkUrl: 'muskeghub://allSessions/session/abc',
    })
    expect(html).not.toContain('data-deeplink="')
    expect(html).toContain('data-success="0"')
  })
})

describe('callback page headers', () => {
  it('pins the page script by hash in the CSP', () => {
    const hash = `sha256-${createHash('sha256').update(CALLBACK_PAGE_SCRIPT, 'utf8').digest('base64')}`
    expect(CALLBACK_PAGE_SCRIPT_HASH).toBe(hash)
    const csp = CALLBACK_PAGE_HEADERS['Content-Security-Policy']!
    expect(csp).toContain(`script-src '${hash}'`)
    expect(csp).toContain("default-src 'none'")
    expect(csp).not.toMatch(/script-src[^;]*unsafe-inline/)
  })

  it('pins both stylesheet variants by hash and allows no unsafe-inline at all', () => {
    const sha = (text: string) => `sha256-${createHash('sha256').update(text, 'utf8').digest('base64')}`
    expect([...CALLBACK_PAGE_STYLE_HASHES]).toEqual([sha(callbackPageStyle(true)), sha(callbackPageStyle(false))])
    const csp = CALLBACK_PAGE_HEADERS['Content-Security-Policy']!
    for (const hash of CALLBACK_PAGE_STYLE_HASHES) expect(csp).toContain(`'${hash}'`)
    expect(csp).not.toContain('unsafe-inline')
    // The rendered pages carry exactly those stylesheets, and no inline style attributes
    for (const isSuccess of [true, false]) {
      const html = generateCallbackPage({ title: 't', isSuccess, errorDetail: 'x' })
      const styles = [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => m[1])
      expect(styles).toEqual([callbackPageStyle(isSuccess)])
      expect(html).not.toMatch(/\sstyle=/)
    }
  })

  it('sets nosniff, no-store and no-referrer', () => {
    expect(CALLBACK_PAGE_HEADERS['X-Content-Type-Options']).toBe('nosniff')
    expect(CALLBACK_PAGE_HEADERS['Cache-Control']).toBe('no-store')
    expect(CALLBACK_PAGE_HEADERS['Referrer-Policy']).toBe('no-referrer')
  })
})
