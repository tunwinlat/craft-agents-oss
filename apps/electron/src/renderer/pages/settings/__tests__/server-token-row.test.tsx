/**
 * Server settings token row: the token is never in renderer memory, so the row can only show a mask and
 * ask main to copy it. (renderToStaticMarkup can't click, so the Copy wiring is checked by walking the
 * element tree of the hook-free row component.)
 */
import { beforeAll, describe, expect, it, mock } from 'bun:test'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

mock.module('@/components/settings', () => ({
  SettingsRow: ({ label, children }: { label: string; children?: React.ReactNode }) => (
    <div data-row={label}>{children}</div>
  ),
}))
mock.module('@/components/ui/button', () => ({
  IconButton: (p: { 'aria-label'?: string; onClick?: () => void }) => <button type="button" aria-label={p['aria-label']} />,
}))

let ServerTokenRow: typeof import('../ServerTokenRow').ServerTokenRow
let copyServerTokenToClipboard: typeof import('../ServerTokenRow').copyServerTokenToClipboard
let TOKEN_MASK: string
beforeAll(async () => {
  ;({ ServerTokenRow, copyServerTokenToClipboard, TOKEN_MASK } = await import('../ServerTokenRow'))
})

function findByAriaLabel(node: React.ReactNode, label: string): React.ReactElement<any> | null {
  if (!React.isValidElement(node)) return null
  const el = node as React.ReactElement<any>
  if (el.props?.['aria-label'] === label) return el
  const kids = React.Children.toArray(el.props?.children)
  for (const k of kids) {
    const hit = findByAriaLabel(k, label)
    if (hit) return hit
  }
  return null
}

describe('ServerTokenRow', () => {
  it('renders a mask, a labelled Copy button and no reveal toggle', () => {
    const html = renderToStaticMarkup(<ServerTokenRow label="Token" copyLabel="Copy token" onCopy={() => {}} />)
    expect(html).toContain(TOKEN_MASK)
    expect(html).toContain('aria-label="Copy token"')
    expect(html).not.toContain('aria-pressed')
    expect(html).not.toMatch(/aria-label="(Show|Hide)"/)
  })

  it('never renders anything but the mask and the provided hint', () => {
    const html = renderToStaticMarkup(<ServerTokenRow label="Token" copyLabel="Copy token" tokenHint="ab12" onCopy={() => {}} />)
    expect(html).toContain(`${TOKEN_MASK}ab12`)
    // The component takes no token prop; a token-shaped value can't appear.
    expect(html).not.toMatch(/[A-Za-z0-9_-]{24,}/)
  })

  it('Copy button invokes onCopy', () => {
    let copied = 0
    const tree = (ServerTokenRow as any)({ label: 'Token', copyLabel: 'Copy token', onCopy: () => { copied++ } })
    const btn = findByAriaLabel(tree, 'Copy token')
    expect(btn).not.toBeNull()
    btn!.props.onClick()
    expect(copied).toBe(1)
  })
})

describe('copyServerTokenToClipboard', () => {
  it('calls copyServerToken and returns true only when main reports success', async () => {
    let calls = 0
    expect(await copyServerTokenToClipboard({ copyServerToken: async () => { calls++; return true } } as any)).toBe(true)
    expect(calls).toBe(1)
    expect(await copyServerTokenToClipboard({ copyServerToken: async () => false } as any)).toBe(false)
  })

  it('returns false (does not throw) when main rejects', async () => {
    expect(await copyServerTokenToClipboard({ copyServerToken: async () => { throw new Error('no') } } as any)).toBe(false)
  })
})

describe('ServerSettingsPage source', () => {
  it('never reads status.token / config.token or writes the token to the clipboard from the renderer', async () => {
    const src = await Bun.file(new URL('../ServerSettingsPage.tsx', import.meta.url)).text()
    expect(src).not.toMatch(/status\.token\b/)
    expect(src).not.toMatch(/config\.token\b/)
    expect(src).not.toMatch(/form\.token\b/)
    expect(src).not.toContain('tokenVisible')
    expect(src).toContain('copyServerTokenToClipboard')
  })
})
