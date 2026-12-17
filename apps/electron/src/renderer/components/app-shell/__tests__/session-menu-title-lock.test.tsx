import { beforeAll, describe, expect, it, mock } from 'bun:test'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import en from '../../../../../../../packages/shared/src/i18n/locales/en.json'
import type { SessionMeta } from '@/atoms/sessions'

// SessionMenu renders inside a Radix menu; stand-ins keep the items inline. Its hooks and the
// platform-specific items are not what is under test: whether Rename / Regenerate title are offered.
mock.module('@/context/ThemeContext', () => ({ useTheme: () => ({ isDark: false }) }))
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: '' }))
mock.module('pdfjs-dist', () => ({ GlobalWorkerOptions: { workerSrc: '' }, getDocument: () => ({}) }))
mock.module('@/components/ui/styled-dropdown', () => {
  const box = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>
  return {
    DropdownMenuSub: box,
    StyledDropdownMenuItem: ({ children }: { children?: React.ReactNode }) => <button type="button" role="menuitem">{children}</button>,
    StyledDropdownMenuSeparator: () => <hr />,
    StyledDropdownMenuSubTrigger: box,
    StyledDropdownMenuSubContent: box,
  }
})
mock.module('@/hooks/useSessionMenuActions', () => ({
  useSessionMenuActions: () => ({
    share: () => {}, shareUnavailable: false, appliedLabelIds: new Set<string>(), refreshTitle: () => {},
    openInNewPanel: () => {}, showInFinder: () => {}, copyPath: () => {},
  }),
}))
mock.module('@/hooks/usePrivateSessionMove', () => ({ usePrivateSessionMove: () => ({ canMove: false, isPrivate: false, move: async () => {} }) }))
mock.module('@/components/messaging/MessagingSessionMenuItem', () => ({ MessagingSessionMenuItem: () => null }))
mock.module('@/components/crafty/SendCraftyHereMenuItem', () => ({ SendCraftyHereMenuItem: () => null }))

let SessionMenu: typeof import('../SessionMenu').SessionMenu
beforeAll(async () => { ;({ SessionMenu } = await import('../SessionMenu')) })

const item: SessionMeta = { id: 'orch', workspaceId: 'w', projectId: 'p', lastMessageRole: 'user', messageCount: 2 } as SessionMeta
const noop = () => {}

async function menu(titleLocked?: boolean): Promise<string> {
  const i18n = createInstance()
  await i18n.init({ lng: 'en', keySeparator: false, resources: { en: { translation: en as Record<string, string> } } })
  return renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>
      <SessionMenu
        item={item} sessionStatuses={[]} titleLocked={titleLocked}
        onRename={noop} onFlag={noop} onUnflag={noop} onArchive={noop} onUnarchive={noop} onMarkUnread={noop}
        onSessionStatusChange={noop} onOpenInNewWindow={noop} onDelete={noop}
      />
    </I18nextProvider>,
  )
}

describe('SessionMenu titleLocked', () => {
  it('standard session (and an orchestrator in standard mode): Rename and Regenerate title are offered, as before', async () => {
    for (const locked of [undefined, false]) {
      const html = await menu(locked)
      expect(html).toContain('>Rename<')
      expect(html).toContain('>Regenerate Title<')
    }
  })

  it('orchestrator in orchestration mode: no Rename, no Regenerate title; everything else stays', async () => {
    const html = await menu(true)
    expect(html).not.toContain('>Rename<')
    expect(html).not.toContain('>Regenerate Title<')
    expect(html).toContain('>Archive<')
    expect(html).toContain('>Delete<')
    // no separator pair left behind where the two items were
    expect(html).not.toContain('<hr/><hr/>')
  })
})
