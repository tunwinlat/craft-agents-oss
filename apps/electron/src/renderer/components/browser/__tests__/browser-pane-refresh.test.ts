import { expect, it, mock } from 'bun:test'
import { createStore } from 'jotai'
import type { BrowserInstanceInfo } from '@craft-agent/shared/protocol'
import { createBrowserPaneRefresh } from '../browser-pane-refresh'
import { retryPrivateLock } from '../../../lib/private-lock-retry'
import {
  acknowledgePrivateLockAtom, captureBrowserPanePublication, pendingPrivateLocksAtom, privateUnlockedWorkspacesAtom,
} from '../../../atoms/private-sessions'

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

it('pauses LIST and suppresses old metadata from relock until the server acknowledges it', async () => {
  const store = createStore()
  const workspace = 'fixture-workspace'
  store.set(privateUnlockedWorkspacesAtom, new Set([workspace]))
  const old = Promise.withResolvers<BrowserInstanceInfo[]>()
  const apply = mock((_items: BrowserInstanceInfo[]) => {})
  const unlockedRefresh = createBrowserPaneRefresh(
    () => old.promise, apply, () => {}, captureBrowserPanePublication(store.get),
  )
  const oldResponse = unlockedRefresh.refresh()

  store.set(privateUnlockedWorkspacesAtom, new Set())
  const lock = store.get(pendingPrivateLocksAtom).get(workspace)!
  const list = mock(async () => [])
  const beforeAck = createBrowserPaneRefresh(list, apply, () => {}, captureBrowserPanePublication(store.get))
  await beforeAck.refresh()
  expect(list).not.toHaveBeenCalled()
  old.resolve([pane])
  await oldResponse
  expect(apply).not.toHaveBeenCalled()

  const acknowledged = Promise.withResolvers<void>()
  const signal = acknowledged.promise.then(() => store.set(acknowledgePrivateLockAtom, lock))
  acknowledged.resolve()
  await signal
  const afterAck = createBrowserPaneRefresh(list, apply, () => {}, captureBrowserPanePublication(store.get))
  await afterAck.refresh()
  expect(list).toHaveBeenCalledTimes(1)
  expect(apply.mock.calls).toEqual([[[]]])
})

it('does not let an earlier lock acknowledgement release a newer relock', () => {
  const store = createStore()
  const workspace = 'fixture-workspace'
  store.set(privateUnlockedWorkspacesAtom, new Set([workspace]))
  store.set(privateUnlockedWorkspacesAtom, new Set())
  const first = store.get(pendingPrivateLocksAtom).get(workspace)!
  store.set(privateUnlockedWorkspacesAtom, new Set([workspace]))
  store.set(privateUnlockedWorkspacesAtom, new Set())
  const second = store.get(pendingPrivateLocksAtom).get(workspace)!

  store.set(acknowledgePrivateLockAtom, first)
  expect(captureBrowserPanePublication(store.get)()).toBe(false)
  store.set(acknowledgePrivateLockAtom, second)
  expect(captureBrowserPanePublication(store.get)()).toBe(true)
})

it('keeps failed relocks pending and recovers only when a targeted retry acknowledges', async () => {
  const store = createStore()
  const workspace = 'fixture-workspace'
  store.set(privateUnlockedWorkspacesAtom, new Set([workspace]))
  store.set(privateUnlockedWorkspacesAtom, new Set())
  const request = store.get(pendingPrivateLocksAtom).get(workspace)!
  const failure = Promise.withResolvers<unknown>()
  const retryStarted = Promise.withResolvers<void>()
  const acknowledgement = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()
  const lock = mock(async () => {
    retryStarted.resolve()
    await acknowledgement.promise
  }).mockRejectedValueOnce(new Error('fixture disconnected'))
  const stop = retryPrivateLock({
    lock,
    isPending: () => store.get(pendingPrivateLocksAtom).get(workspace) === request,
    onAcknowledged: () => {
      store.set(acknowledgePrivateLockAtom, request)
      released.resolve()
    },
    onFailure: failure.resolve,
    delayMs: 0,
  })

  await failure.promise
  expect(captureBrowserPanePublication(store.get)()).toBe(false)
  await retryStarted.promise
  expect(lock).toHaveBeenCalledTimes(2)
  expect(captureBrowserPanePublication(store.get)()).toBe(false)

  acknowledgement.resolve()
  await released.promise
  expect(captureBrowserPanePublication(store.get)()).toBe(true)
  stop()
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
