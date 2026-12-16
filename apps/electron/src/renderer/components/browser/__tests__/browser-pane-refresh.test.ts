import { expect, it, mock } from 'bun:test'
import type { BrowserInstanceInfo } from '@craft-agent/shared/protocol'
import { createBrowserPaneRefresh } from '../browser-pane-refresh'

const pane: BrowserInstanceInfo = {
  id: 'fixture-pane',
  title: 'Synthetic private page',
  url: 'https://example.com',
  favicon: null,
  themeColor: null,
  isLoading: false,
  canGoBack: false,
  canGoForward: false,
  isVisible: true,
  agentControlActive: false,
  ownerSessionId: 'fixture-session',
  boundSessionId: null,
  ownerType: 'session',
}

it('does not publish a LIST response from before a relock replaced its subscription', async () => {
  const old = Promise.withResolvers<BrowserInstanceInfo[]>()
  const apply = mock((_items: BrowserInstanceInfo[]) => {})
  const oldSubscription = createBrowserPaneRefresh(() => old.promise, apply, () => {})
  const olderRefresh = oldSubscription.refresh()
  oldSubscription.dispose()

  const lockedSubscription = createBrowserPaneRefresh(async () => [], apply, () => {})
  await lockedSubscription.refresh()
  old.resolve([pane])
  await olderRefresh
  expect(apply.mock.calls).toEqual([[[]]])
  lockedSubscription.dispose()
})

it('discards invalidated metadata and reconciles once the pending refresh settles', async () => {
  const old = Promise.withResolvers<BrowserInstanceInfo[]>()
  const applied = Promise.withResolvers<BrowserInstanceInfo[]>()
  const list = mock(() => old.promise).mockImplementationOnce(() => old.promise).mockImplementation(async () => [])
  const refresh = createBrowserPaneRefresh(list, applied.resolve, applied.reject)
  const pending = refresh.refresh()
  refresh.invalidate()
  refresh.invalidate()
  expect(list).toHaveBeenCalledTimes(1)
  old.resolve([pane])
  await pending
  expect(await applied.promise).toEqual([])
  expect(list).toHaveBeenCalledTimes(2)
  refresh.dispose()
})
