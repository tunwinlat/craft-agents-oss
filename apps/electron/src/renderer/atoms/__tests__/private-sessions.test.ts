import { afterEach, describe, expect, it } from 'bun:test'
import { createStore } from 'jotai'
import type { Message, Session } from '../../../shared/types'
import {
  isPrivateLockedError,
  isRedactedPrivateSession,
  mergePrivateSessionContent,
  panelsShowPrivate,
  privateListVisibleAtom,
  privateUnlockedWorkspacesAtom,
  redactPrivateSession,
  relockedWorkspaces,
  routeShowsPrivate,
  withoutWorkspaces,
} from '../private-sessions'
import { panelStackAtom, type PanelStackEntry } from '../panel-stack'
import { routes, type ViewRoute } from '../../../shared/routes'
import {
  ensureSessionMessagesLoadedAtom,
  extractSessionMeta,
  loadedSessionsAtom,
  markSessionPrivateLockedAtom,
  redactLockedPrivateSessionsAtom,
  refreshPrivateSessionsAfterUnlockAtom,
  refreshSessionsMetadataAtom,
  sessionAtomFamily,
  sessionMetaMapAtom,
} from '../sessions'
import { getSessionPreviewText, getSessionTitle } from '../../utils/session'
import i18next from 'i18next'
import en from '../../../../../../packages/shared/src/i18n/locales/en.json'

const WS = 'ws-1'

function msg(id: string): Message {
  return { id, role: 'user', content: `content:${id}`, timestamp: 1 }
}

function makeSession(overrides: Partial<Session> & { privateLocked?: boolean } = {}): Session {
  return {
    id: 'p1',
    workspaceId: WS,
    messages: [],
    permissionMode: 'ask',
    supportsBranching: true,
    ...overrides,
  } as Session
}

/** What a locked connection receives for a private session */
function redacted(id: string, overrides: Partial<Session> = {}): Session {
  return makeSession({ id, isPrivate: true, privateLocked: true, ...overrides })
}

function seed(store: ReturnType<typeof createStore>, sessions: Session[], loaded: string[] = []) {
  const map = new Map()
  for (const s of sessions) {
    store.set(sessionAtomFamily(s.id), s)
    map.set(s.id, extractSessionMeta(s))
  }
  store.set(sessionMetaMapAtom, map)
  store.set(loadedSessionsAtom, new Set(loaded))
}

describe('private session helpers', () => {
  it('isPrivateLockedError branches on .code and falls back to the message token', () => {
    expect(isPrivateLockedError(Object.assign(new Error('x'), { code: 'PRIVATE_LOCKED' }))).toBe(true)
    // What the Electron contextBridge leaves of it
    expect(isPrivateLockedError(new Error("Error invoking remote method 'x': PRIVATE_LOCKED: Private sessions are locked"))).toBe(true)
    expect(isPrivateLockedError(Object.assign(new Error('x'), { code: 'HANDLER_ERROR' }))).toBe(false)
    expect(isPrivateLockedError(new Error('NOT_PRIVATE_LOCKED_REALLY'))).toBe(false)
    expect(isPrivateLockedError(null)).toBe(false)
    expect(isPrivateLockedError('PRIVATE_LOCKED')).toBe(true)
  })

  it('withoutWorkspaces / relockedWorkspaces', () => {
    const set = new Set(['a', 'b'])
    expect(withoutWorkspaces(set, ['c', undefined])).toBe(set)
    expect([...withoutWorkspaces(set, ['a'])]).toEqual(['b'])
    expect(relockedWorkspaces(new Set(['a', 'b']), new Set(['b']))).toEqual(['a'])
    expect(relockedWorkspaces(new Set(), new Set(['a']))).toEqual([])
  })

  it('a redacted copy never replaces a real name; a real copy always wins', () => {
    const existing = { isPrivate: true, name: 'Tax return', preview: 'my SSN' }
    const merged = mergePrivateSessionContent({ isPrivate: true, privateLocked: true } as never, existing)
    expect(merged).toMatchObject({ name: 'Tax return', preview: 'my SSN' })
    const real = mergePrivateSessionContent({ isPrivate: true, name: 'Renamed' }, existing)
    expect(real.name).toBe('Renamed')
  })

  it('redactPrivateSession drops name and preview of private sessions only', () => {
    const out = redactPrivateSession({ isPrivate: true, name: 'n', preview: 'p' })
    expect(out.name).toBeUndefined()
    expect(out.preview).toBeUndefined()
    expect(isRedactedPrivateSession(out)).toBe(true)
    const regular = { isPrivate: false, name: 'n' }
    expect(redactPrivateSession(regular)).toBe(regular)
  })

  it('a redacted session is titled "Private session" with no preview', () => {
    // i18next isn't initialised in unit tests; compare with what the key resolves to there
    const placeholder = i18next.t('session.privateTitle', 'Private session')
    expect((en as Record<string, string>)['session.privateTitle']).toBe('Private session')
    const meta = extractSessionMeta(redacted('p1', { messages: [msg('m1')] }))
    expect(getSessionTitle(meta)).toBe(placeholder)
    // Even a stale name or loaded messages don't show once the session is marked redacted
    const stale = { ...meta, name: 'Tax return', preview: 'my SSN' }
    expect(getSessionTitle(stale)).toBe(placeholder)
    expect(getSessionTitle(stale)).not.toBe('Tax return')
    expect(getSessionPreviewText(stale)).toBeNull()
    // An ordinary private session in the unlocked list keeps its own title
    expect(getSessionTitle(makeSession({ isPrivate: true, name: 'Plans' }))).toBe('Plans')
  })
})

describe('private sessions and the server-side lock (#14)', () => {
  const originalWindow = globalThis.window
  afterEach(() => {
    if (originalWindow) globalThis.window = originalWindow
    else {
      // @ts-expect-error test cleanup for window shim
      delete globalThis.window
    }
  })

  it('a redacted refresh does not clobber names while unlocked', () => {
    const store = createStore()
    store.set(privateUnlockedWorkspacesAtom, new Set([WS]))
    seed(store, [makeSession({ id: 'p1', isPrivate: true, name: 'Tax return', preview: 'my SSN' })])

    store.set(refreshSessionsMetadataAtom, { sessions: [redacted('p1')], loadedSessionIds: new Set<string>(), removeMissing: false })

    expect(store.get(sessionMetaMapAtom).get('p1')).toMatchObject({ name: 'Tax return', preview: 'my SSN' })
    expect(store.get(sessionAtomFamily('p1'))?.name).toBe('Tax return')
  })

  it('a real copy arriving while locked is redacted before it is stored', () => {
    const store = createStore()
    seed(store, [redacted('p1')])

    store.set(refreshSessionsMetadataAtom, {
      sessions: [makeSession({ id: 'p1', isPrivate: true, name: 'Tax return', preview: 'my SSN' }), makeSession({ id: 'r1', name: 'Regular' })],
      loadedSessionIds: new Set<string>(),
      removeMissing: false,
    })

    const meta = store.get(sessionMetaMapAtom).get('p1')
    expect(meta?.name).toBeUndefined()
    expect(meta?.preview).toBeUndefined()
    expect(meta?.privateLocked).toBe(true)
    expect(store.get(sessionAtomFamily('p1'))?.name).toBeUndefined()
    expect(store.get(sessionMetaMapAtom).get('r1')?.name).toBe('Regular')
  })

  it('relocking drops names, previews and loaded messages of private sessions', () => {
    const store = createStore()
    seed(store, [
      makeSession({ id: 'p1', isPrivate: true, name: 'Tax return', preview: 'my SSN', messages: [msg('m1')] }),
      makeSession({ id: 'p2', isPrivate: true, name: 'Running', isProcessing: true, messages: [msg('m2')] }),
      makeSession({ id: 'r1', name: 'Regular', messages: [msg('m3')] }),
    ], ['p1', 'p2', 'r1'])

    store.set(redactLockedPrivateSessionsAtom)

    const metas = store.get(sessionMetaMapAtom)
    expect(metas.get('p1')).toMatchObject({ privateLocked: true })
    expect(metas.get('p1')?.name).toBeUndefined()
    expect(metas.get('p1')?.preview).toBeUndefined()
    expect(store.get(sessionAtomFamily('p1'))?.messages).toEqual([])
    expect(store.get(loadedSessionsAtom).has('p1')).toBe(false)
    // Still running: name goes, messages stay (streaming appends to them)
    expect(metas.get('p2')?.name).toBeUndefined()
    expect(store.get(sessionAtomFamily('p2'))?.messages).toHaveLength(1)
    // Regular sessions are untouched
    expect(metas.get('r1')?.name).toBe('Regular')
    expect(store.get(sessionAtomFamily('r1'))?.messages).toHaveLength(1)
    expect(store.get(loadedSessionsAtom).has('r1')).toBe(true)
  })

  it('relocking leaves sessions of a workspace that is still unlocked alone', () => {
    const store = createStore()
    store.set(privateUnlockedWorkspacesAtom, new Set(['ws-2']))
    seed(store, [makeSession({ id: 'p9', workspaceId: 'ws-2', isPrivate: true, name: 'Other' })])
    store.set(redactLockedPrivateSessionsAtom)
    expect(store.get(sessionMetaMapAtom).get('p9')?.name).toBe('Other')
  })

  it('the unlock refresh brings real names back, and only upserts private sessions', async () => {
    const store = createStore()
    seed(store, [redacted('p1'), makeSession({ id: 'r1', name: 'Local edit' })])
    store.set(privateUnlockedWorkspacesAtom, new Set([WS]))
    globalThis.window = {
      electronAPI: {
        getSessions: async () => [
          makeSession({ id: 'p1', isPrivate: true, name: 'Tax return', preview: 'my SSN' }),
          makeSession({ id: 'r1', name: 'Server copy' }),
        ],
      },
    } as unknown as typeof window

    const complete = await store.set(refreshPrivateSessionsAfterUnlockAtom, WS)

    expect(complete).toBe(true)
    expect(store.get(sessionMetaMapAtom).get('p1')).toMatchObject({ name: 'Tax return', preview: 'my SSN' })
    expect(store.get(sessionMetaMapAtom).get('p1')?.privateLocked).toBeUndefined()
    expect(getSessionTitle(store.get(sessionMetaMapAtom).get('p1')!)).toBe('Tax return')
    expect(store.get(sessionMetaMapAtom).get('r1')?.name).toBe('Local edit')
  })

  it('the unlock refresh reports a server that still redacts', async () => {
    const store = createStore()
    seed(store, [redacted('p1')])
    store.set(privateUnlockedWorkspacesAtom, new Set([WS]))
    globalThis.window = { electronAPI: { getSessions: async () => [redacted('p1')] } } as unknown as typeof window
    expect(await store.set(refreshPrivateSessionsAfterUnlockAtom, WS)).toBe(false)
  })

  it('the unlock refresh is dropped when Private was locked again before it answered', async () => {
    const store = createStore()
    seed(store, [redacted('p1')])
    store.set(privateUnlockedWorkspacesAtom, new Set([WS]))
    globalThis.window = {
      electronAPI: {
        getSessions: async () => {
          store.set(privateUnlockedWorkspacesAtom, new Set())
          return [makeSession({ id: 'p1', isPrivate: true, name: 'Tax return' })]
        },
      },
    } as unknown as typeof window
    expect(await store.set(refreshPrivateSessionsAfterUnlockAtom, WS)).toBe(false)
    expect(store.get(sessionMetaMapAtom).get('p1')?.name).toBeUndefined()
  })

  it('PRIVATE_LOCKED while opening a session locks its workspace in this window', async () => {
    const store = createStore()
    seed(store, [makeSession({ id: 'p1', isPrivate: true, name: 'Tax return' })])
    store.set(privateUnlockedWorkspacesAtom, new Set([WS, 'ws-2']))
    globalThis.window = {
      electronAPI: {
        getSessionMessages: async () => { throw new Error('PRIVATE_LOCKED: Private sessions are locked') },
      },
    } as unknown as typeof window

    await expect(store.set(ensureSessionMessagesLoadedAtom, 'p1')).rejects.toThrow('PRIVATE_LOCKED')
    expect([...store.get(privateUnlockedWorkspacesAtom)]).toEqual(['ws-2'])
  })

  it('other load errors leave the unlock alone', async () => {
    const store = createStore()
    seed(store, [makeSession({ id: 'p1', isPrivate: true })])
    store.set(privateUnlockedWorkspacesAtom, new Set([WS]))
    globalThis.window = {
      electronAPI: { getSessionMessages: async () => { throw new Error('timeout') } },
    } as unknown as typeof window
    await expect(store.set(ensureSessionMessagesLoadedAtom, 'p1')).rejects.toThrow('timeout')
    expect(store.get(privateUnlockedWorkspacesAtom).has(WS)).toBe(true)
  })

  it('markSessionPrivateLockedAtom marks a session the window thought was regular as private', () => {
    const store = createStore()
    seed(store, [makeSession({ id: 's1', name: 'Moved elsewhere' })])
    store.set(privateUnlockedWorkspacesAtom, new Set([WS]))
    store.set(markSessionPrivateLockedAtom, 's1')
    expect(store.get(sessionMetaMapAtom).get('s1')?.isPrivate).toBe(true)
    expect(store.get(privateUnlockedWorkspacesAtom).size).toBe(0)
  })
})

describe('loading a redacted session once unlocked', () => {
  const originalWindow = globalThis.window
  afterEach(() => {
    if (originalWindow) globalThis.window = originalWindow
    else {
      // @ts-expect-error test cleanup for window shim
      delete globalThis.window
    }
  })

  it('takes the real name and preview from the loaded session', async () => {
    const store = createStore()
    seed(store, [redacted('p1')])
    store.set(privateUnlockedWorkspacesAtom, new Set([WS]))
    globalThis.window = {
      electronAPI: {
        getSessionMessages: async () => makeSession({ id: 'p1', isPrivate: true, name: 'Tax return', preview: 'my SSN', messages: [msg('m1')] }),
      },
    } as unknown as typeof window

    await store.set(ensureSessionMessagesLoadedAtom, 'p1')

    expect(store.get(sessionAtomFamily('p1'))).toMatchObject({ name: 'Tax return', preview: 'my SSN' })
    expect((store.get(sessionAtomFamily('p1')) as { privateLocked?: boolean } | null)?.privateLocked).toBeUndefined()
    expect(store.get(sessionMetaMapAtom).get('p1')).toMatchObject({ name: 'Tax return', preview: 'my SSN' })
    expect(store.get(sessionMetaMapAtom).get('p1')?.privateLocked).toBeUndefined()
  })
})

describe('Private stays unlocked while any panel shows it (#28)', () => {
  function panel(id: string, route: string): PanelStackEntry {
    return { id, route: route as ViewRoute, proportion: 1, panelType: 'session', laneId: 'main' }
  }

  it('recognises the Private list with and without a session open', () => {
    expect(routeShowsPrivate(routes.view.private())).toBe(true)
    expect(routeShowsPrivate(routes.view.private('s1'))).toBe(true)
    expect(routeShowsPrivate(routes.view.allSessions('s1'))).toBe(false)
    expect(routeShowsPrivate(routes.view.archived())).toBe(false)
    expect(routeShowsPrivate(null)).toBe(false)
  })

  it('is true when an unfocused panel still shows Private', () => {
    expect(panelsShowPrivate([panel('a', routes.view.private('s1')), panel('b', routes.view.allSessions('s2'))])).toBe(true)
    expect(panelsShowPrivate([panel('a', routes.view.allSessions('s1')), panel('b', routes.view.flagged())])).toBe(false)
    expect(panelsShowPrivate([])).toBe(false)
  })

  it('privateListVisibleAtom follows the whole panel stack, not the focused panel', () => {
    const store = createStore()
    store.set(panelStackAtom, [panel('a', routes.view.private('s1'))])
    expect(store.get(privateListVisibleAtom)).toBe(true)
    // A second panel opened from Private on a Private route (Cmd+Shift+Click, New chat in panel)
    store.set(panelStackAtom, [panel('a', routes.view.private('s1')), panel('b', routes.view.private('s2'))])
    expect(store.get(privateListVisibleAtom)).toBe(true)
    // The first panel moves to All Sessions while the second still shows Private
    store.set(panelStackAtom, [panel('a', routes.view.allSessions()), panel('b', routes.view.private('s2'))])
    expect(store.get(privateListVisibleAtom)).toBe(true)
    // The last Private panel closes
    store.set(panelStackAtom, [panel('a', routes.view.allSessions())])
    expect(store.get(privateListVisibleAtom)).toBe(false)
  })
})
