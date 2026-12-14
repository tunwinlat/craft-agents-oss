import { describe, expect, it } from 'bun:test'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ReactElement } from 'react'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import en from '@craft-agent/shared/i18n/locales/en.json'
import { UntrustedLinkDetails } from './UntrustedLinkDetails'
import { planDeepLink } from '@/lib/deep-link-trust'

/** Same interpolation setting as the app (escapeValue: false): React is what escapes. */
async function render(element: ReactElement): Promise<string> {
  const i18n = createInstance()
  await i18n.init({ lng: 'en', keySeparator: false, interpolation: { escapeValue: false }, resources: { en: { translation: en } } })
  return renderToStaticMarkup(<I18nextProvider i18n={i18n}>{element}</I18nextProvider>)
}

describe('UntrustedLinkDetails', () => {
  it('shows what a new session would get, as text', async () => {
    const plan = planDeepLink({
      trusted: false,
      action: 'new-session',
      actionParams: { name: '<b>Report</b>', input: '<img src=x onerror=alert(1)> hello\nsecond line', send: 'true' },
    })
    if (plan?.kind !== 'confirm') throw new Error('expected a confirmation')
    const html = await render(<UntrustedLinkDetails request={plan} />)
    expect(html).toContain('Start a new session')
    expect(html).toContain('Session name: &lt;b&gt;Report&lt;/b&gt;')
    expect(html).toContain('Text to add: &lt;img src=x onerror=alert(1)&gt; hello…')
    expect(html).not.toContain('<img')
    expect(html).not.toContain('second line')
  })

  it('shows the new name for a rename', async () => {
    const plan = planDeepLink({ trusted: false, action: 'rename-session', actionParams: { id: 's1', name: 'New title' } })
    if (plan?.kind !== 'confirm') throw new Error('expected a confirmation')
    const html = await render(<UntrustedLinkDetails request={plan} />)
    expect(html).toContain('Rename a session')
    expect(html).toContain('Item: s1')
    expect(html).toContain('New name: New title')
  })
})
