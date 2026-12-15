/**
 * Sharing opt-in on the client (#71): share/publish actions call
 * ensureSharingConsent before uploading. While the kind is off it must open
 * the consent request (and wait), never report "go ahead" on its own.
 */
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { createInstance, type TFunction } from 'i18next'
import en from '@craft-agent/shared/i18n/locales/en.json'
import type { ShareKindStatus, SharingStatus } from '@craft-agent/shared/sharing/policy'
import {
  cancelSharingConsent,
  confirmSharingConsent,
  describeSharingRefusal,
  ensureSharingConsent,
  getPendingSharingConsent,
  resolveFocusReturnTarget,
  getSharingStatusSnapshot,
  resetSharingStatusForTests,
  type SharingConsentRequest,
} from '../useSharingStatus'
import { sharingConsentCopy } from '@/components/sharing/consent-copy'
import { runSharingToggle } from '@/pages/settings/sharing-toggle'

function kindStatus(kind: 'session' | 'pages', patch: Partial<ShareKindStatus> = {}): ShareKindStatus {
  return { kind, enabled: false, available: true, host: 'thecraftagents.com', isUpstream: true, reason: 'disabled', ...patch }
}

let serverStatus: SharingStatus
let setCalls: Array<{ kind: string; enabled: boolean; host?: string }>
let pending: SharingConsentRequest | null

const g = globalThis as unknown as { window?: unknown }
const hadWindow = 'window' in g
const originalWindow = g.window

beforeEach(async () => {
  resetSharingStatusForTests()
  serverStatus = { session: kindStatus('session'), pages: kindStatus('pages') }
  setCalls = []
  g.window = {
    electronAPI: {
      getSharingStatus: async () => serverStatus,
      setSharingEnabled: async (kind: 'session' | 'pages', enabled: boolean, host?: string) => {
        setCalls.push({ kind, enabled, host })
        serverStatus = { ...serverStatus, [kind]: kindStatus(kind, { enabled, reason: enabled ? undefined : 'disabled' }) }
        return serverStatus
      },
    },
  }
  pending = null
})

afterEach(() => {
  resetSharingStatusForTests()
  if (hadWindow) g.window = originalWindow
  else delete g.window
})

/** Start ensureSharingConsent and capture the request it opens, if any */
async function start(kind: 'session' | 'pages', intent: 'share' | 'publish' | 'settings') {
  let settled: boolean | undefined
  const promise = ensureSharingConsent(kind, intent).then(v => { settled = v; return v })
  // Let the status refresh resolve
  await new Promise(r => setTimeout(r, 0))
  pending = getPendingSharingConsent()
  return { promise, settled: () => settled }
}

describe('ensureSharingConsent', () => {
  it('opens the consent request before the first upload and waits for the user', async () => {
    const { promise, settled } = await start('session', 'share')
    expect(settled()).toBeUndefined()
    expect(pending?.status).toMatchObject({ kind: 'session', host: 'thecraftagents.com' })
    expect(pending?.intent).toBe('share')
    expect(setCalls).toEqual([])

    await confirmSharingConsent(pending!)
    expect(await promise).toBe(true)
    expect(setCalls).toEqual([{ kind: 'session', enabled: true, host: 'thecraftagents.com' }])
    expect(getSharingStatusSnapshot()?.session.enabled).toBe(true)
  })

  it('goes ahead without asking once the kind is on for this host', async () => {
    serverStatus = { ...serverStatus, session: kindStatus('session', { enabled: true, reason: undefined }) }
    const { promise } = await start('session', 'share')
    expect(pending).toBeNull()
    expect(await promise).toBe(true)
  })

  it('cancel resolves false and turns nothing on', async () => {
    const { promise } = await start('pages', 'publish')
    expect(pending?.status.kind).toBe('pages')
    cancelSharingConsent(pending!)
    expect(await promise).toBe(false)
    expect(setCalls).toEqual([])
  })

  it('does not offer consent for a kind the operator turned off', async () => {
    serverStatus = { ...serverStatus, pages: kindStatus('pages', { available: false, reason: 'unavailable', host: null }) }
    const { promise } = await start('pages', 'publish')
    expect(pending).toBeNull()
    expect(await promise).toBe(false)
  })

  it('asks again (host changed) when the stored consent is for another host', async () => {
    serverStatus = { ...serverStatus, session: kindStatus('session', { reason: 'consent-required', host: 'share.example.com', isUpstream: false }) }
    const { promise } = await start('session', 'share')
    expect(pending?.status).toMatchObject({ host: 'share.example.com', reason: 'consent-required' })
    cancelSharingConsent(pending!)
    expect(await promise).toBe(false)
  })
})

describe('consent dialog copy and refusal text', () => {
  let t: TFunction
  beforeEach(async () => {
    const i18n = createInstance()
    await i18n.init({ lng: 'en', keySeparator: false, interpolation: { escapeValue: false }, resources: { en: { translation: en } } })
    t = i18n.t
  })

  it('names the host, who runs it and what a session share uploads', () => {
    const copy = sharingConsentCopy(t, { kind: 'session', host: 'thecraftagents.com', isUpstream: true, hostChanged: false, intent: 'share' })
    expect(copy.title).toBe('Share sessions on thecraftagents.com?')
    expect(copy.description).toContain('thecraftagents.com')
    expect(copy.description).toContain('tool results')
    expect(copy.description).toContain('folder paths')
    expect(copy.upstreamNote).toBe('thecraftagents.com is run by the upstream Craft Agents project, not by Muskeg Hub.')
    expect(copy.confirmLabel).toBe('Turn On and Share')
  })

  it('omits the upstream note for a self-hosted destination and explains a host change', () => {
    const copy = sharingConsentCopy(t, { kind: 'pages', host: 'share.example.com', isUpstream: false, hostChanged: true, intent: 'publish' })
    expect(copy.title).toBe('Sharing address changed')
    expect(copy.description).toContain('share.example.com')
    expect(copy.details).toContain('data snapshot')
    expect(copy.upstreamNote).toBeUndefined()
    expect(copy.confirmLabel).toBe('Turn On and Publish')
  })

  it('maps server refusal codes to text without the raw code', () => {
    expect(describeSharingRefusal(t, 'SHARING_DISABLED', 'thecraftagents.com')).toBe('Sharing is off. Turn it on in Settings → App → Sharing.')
    expect(describeSharingRefusal(t, 'PAGE_SHARING_DISABLED: SHARING_CONSENT_REQUIRED: moved', 'share.example.com'))
      .toBe('The sharing address changed to share.example.com. Turn sharing on again in Settings → App → Sharing.')
    expect(describeSharingRefusal(t, 'SHARING_UNAVAILABLE', null)).toBe('Sharing is turned off for this install.')
  })
})

describe('resolveFocusReturnTarget (focus after the consent dialog closes)', () => {
  type Fake = { id?: string; closest: (sel: string) => Fake | null; getAttribute: (n: string) => string | null }
  const body = { closest: () => null, getAttribute: () => null } as Fake
  const trigger = { id: 'menu-trigger', closest: () => null, getAttribute: () => null } as Fake
  const doc = (active: Fake | null) => ({
    activeElement: active, body, getElementById: (id: string) => (id === 'menu-trigger' ? trigger : null),
  }) as never

  it('returns the focused control when it is not inside a menu (Settings switch, Publish button)', () => {
    const button = { closest: () => null, getAttribute: () => null } as Fake
    expect(resolveFocusReturnTarget(doc(button))).toBe(button as never)
  })

  it('returns the menu trigger instead of a menu item that will unmount', () => {
    const menu = { closest: () => null, getAttribute: (n: string) => (n === 'aria-labelledby' ? 'menu-trigger' : null) } as Fake
    const item = { closest: (sel: string) => (sel === '[role="menu"]' ? menu : null), getAttribute: () => null } as Fake
    expect(resolveFocusReturnTarget(doc(item))).toBe(trigger as never)
  })

  it('returns null for body, nothing focused, or a menu without a trigger (context menu)', () => {
    expect(resolveFocusReturnTarget(doc(body))).toBeNull()
    expect(resolveFocusReturnTarget(doc(null))).toBeNull()
    const ctxMenu = { closest: () => null, getAttribute: () => null } as Fake
    const item = { closest: () => ctxMenu, getAttribute: () => null } as Fake
    expect(resolveFocusReturnTarget(doc(item))).toBeNull()
    expect(resolveFocusReturnTarget(undefined)).toBeNull()
  })
})

describe('Settings sharing switch (runSharingToggle)', () => {
  function deps(log: string[], fail = false) {
    return {
      ensureConsent: async () => { log.push('consent'); if (fail) throw new Error('SHARING_CONSENT_MISMATCH: x'); return false },
      turnOff: async () => { log.push('off') },
      setBusy: (b: boolean) => { log.push(`busy:${b}`) },
      onError: () => { log.push('error') },
    }
  }

  it('turning on never disables the switch, so focus can return to it after Cancel or Escape', async () => {
    const log: string[] = []
    await runSharingToggle(kindStatus('session'), true, deps(log))
    expect(log).toEqual(['consent'])
    const failed: string[] = []
    await runSharingToggle(kindStatus('session'), true, deps(failed, true))
    expect(failed).toEqual(['consent', 'error'])
  })

  it('turning off marks the switch busy only while the call runs', async () => {
    const log: string[] = []
    await runSharingToggle(kindStatus('pages', { enabled: true, reason: undefined }), false, deps(log))
    expect(log).toEqual(['busy:true', 'off', 'busy:false'])
  })
})
