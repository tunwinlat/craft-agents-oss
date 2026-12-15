import { describe, expect, it } from 'bun:test'
import {
  UPSTREAM_SHARE_HOST,
  SharingError,
  applySharingChange,
  buildShareDestination,
  evaluateShareKind,
  isSharingRefusal,
  normalizeShareBaseUrl,
  normalizeSharingSettings,
  resolveExistingShareTarget,
  sharingRefusalCode,
} from './policy.ts'

const upstreamSession = buildShareDestination('session', 'https://thecraftagents.com')
const upstreamPages = buildShareDestination('pages', 'https://thecraftagents.com/p/api')

describe('evaluateShareKind', () => {
  it('is off by default for both kinds (fresh install or upgrade with no stored setting)', () => {
    for (const stored of [undefined, {}, { session: {} }, { session: { enabled: 'yes' } } as never]) {
      const session = evaluateShareKind('session', stored, upstreamSession, true)
      expect(session.enabled).toBe(false)
      expect(session.available).toBe(true)
      expect(session.reason).toBe('disabled')
      expect(session.host).toBe(UPSTREAM_SHARE_HOST)
      expect(session.isUpstream).toBe(true)
      expect(evaluateShareKind('pages', stored, upstreamPages, true).enabled).toBe(false)
    }
  })

  it('is on only when enabled for the same host the user confirmed', () => {
    const stored = { session: { enabled: true, consentedHost: 'thecraftagents.com' } }
    const on = evaluateShareKind('session', stored, upstreamSession, true)
    expect(on.enabled).toBe(true)
    expect(on.reason).toBeUndefined()
    // Turning sessions on does not turn pages on
    expect(evaluateShareKind('pages', stored, upstreamPages, true).enabled).toBe(false)
  })

  it('asks again when the destination host changes', () => {
    const stored = { session: { enabled: true, consentedHost: 'thecraftagents.com' } }
    const moved = buildShareDestination('session', 'https://share.example.com')
    expect(evaluateShareKind('session', stored, moved, true)).toMatchObject({
      enabled: false,
      available: true,
      reason: 'consent-required',
      host: 'share.example.com',
      isUpstream: false,
    })
  })

  it('enabled without a recorded host is not enough', () => {
    expect(evaluateShareKind('session', { session: { enabled: true } }, upstreamSession, true).reason).toBe('consent-required')
  })

  it('is unavailable when the operator turned the feature off, even if the user opted in', () => {
    const stored = { pages: { enabled: true, consentedHost: 'thecraftagents.com' } }
    expect(evaluateShareKind('pages', stored, upstreamPages, false)).toMatchObject({ enabled: false, available: false, reason: 'unavailable' })
  })

  it('is unavailable when the destination URL is not acceptable', () => {
    const stored = { session: { enabled: true, consentedHost: 'evil.example' } }
    const plainHttp = buildShareDestination('session', 'http://evil.example')
    expect(evaluateShareKind('session', stored, plainHttp, true)).toMatchObject({ enabled: false, available: false, reason: 'unavailable', host: null })
  })
})

describe('normalizeShareBaseUrl', () => {
  it('accepts https and strips trailing slashes', () => {
    expect(normalizeShareBaseUrl(' https://share.example.com/ ')).toBe('https://share.example.com')
    expect(normalizeShareBaseUrl('https://share.example.com/p/api//')).toBe('https://share.example.com/p/api')
  })

  it('accepts plain http only on loopback (local Worker development)', () => {
    expect(normalizeShareBaseUrl('http://localhost:8787/p/api')).toBe('http://localhost:8787/p/api')
    expect(normalizeShareBaseUrl('http://127.0.0.1:8787')).toBe('http://127.0.0.1:8787')
    expect(normalizeShareBaseUrl('http://share.example.com')).toBeNull()
    expect(normalizeShareBaseUrl('http://192.168.1.1')).toBeNull()
  })

  it('refuses a query or fragment (paths are appended to the base)', () => {
    for (const bad of ['https://share.example.com/?x=1', 'https://share.example.com/p/api#frag', 'https://share.example.com/?', 'https://share.example.com/#']) {
      expect(normalizeShareBaseUrl(bad)).toBeNull()
    }
  })

  it('refuses other schemes, embedded credentials and garbage', () => {
    for (const bad of ['ftp://share.example.com', 'file:///tmp/x', 'javascript:alert(1)', 'https://user:pw@share.example.com', 'not a url', '', '   ', undefined, null]) {
      expect(normalizeShareBaseUrl(bad as string | undefined)).toBeNull()
    }
  })
})

describe('applySharingChange', () => {
  const now = 1_765_000_000_000

  it('turning on records the confirmed host', () => {
    const next = applySharingChange(undefined, 'session', true, 'thecraftagents.com', upstreamSession, true, now)
    expect(next.session).toEqual({ enabled: true, consentedHost: 'thecraftagents.com', consentedAt: now, knownHosts: ['thecraftagents.com'] })
    expect(next.pages).toBeUndefined()
  })

  it('refuses to turn on without the host the user was shown', () => {
    expect(() => applySharingChange(undefined, 'session', true, undefined, upstreamSession, true, now)).toThrow(SharingError)
    try {
      applySharingChange(undefined, 'session', true, 'share.example.com', upstreamSession, true, now)
      throw new Error('expected a refusal')
    } catch (error) {
      expect(error).toBeInstanceOf(SharingError)
      expect((error as SharingError).code).toBe('SHARING_CONSENT_MISMATCH')
    }
  })

  it('refuses to turn on a kind that is unavailable', () => {
    try {
      applySharingChange(undefined, 'pages', true, 'thecraftagents.com', upstreamPages, false, now)
      throw new Error('expected a refusal')
    } catch (error) {
      expect((error as SharingError).code).toBe('SHARING_UNAVAILABLE')
    }
  })

  it('turning off forgets the confirmation, so turning on again asks again', () => {
    const on = applySharingChange(undefined, 'pages', true, 'thecraftagents.com', upstreamPages, true, now)
    const off = applySharingChange(on, 'pages', false, undefined, upstreamPages, true, now)
    expect(off.pages).toEqual({ enabled: false, knownHosts: ['thecraftagents.com'] })
    expect(evaluateShareKind('pages', off, upstreamPages, true).reason).toBe('disabled')
  })

  it('turning off always works, even when the kind is unavailable', () => {
    const on = { pages: { enabled: true, consentedHost: 'thecraftagents.com' } }
    expect(applySharingChange(on, 'pages', false, undefined, upstreamPages, false, now).pages).toEqual({ enabled: false })
  })
})

describe('normalizeSharingSettings', () => {
  it('drops unknown kinds and malformed values', () => {
    expect(normalizeSharingSettings({
      session: { enabled: true, consentedHost: ' TheCraftAgents.com ', consentedAt: 'x' },
      pages: 'on',
      viewer: { enabled: true },
    })).toEqual({ session: { enabled: true, consentedHost: 'thecraftagents.com' } })
    expect(normalizeSharingSettings(null)).toEqual({})
    expect(normalizeSharingSettings('on')).toEqual({})
  })
})

describe('refusal codes', () => {
  it('maps each reason to a code the client can recognise after the RPC hop', () => {
    const status = (reason: 'disabled' | 'consent-required' | 'unavailable') =>
      ({ kind: 'session', enabled: false, available: reason !== 'unavailable', host: 'thecraftagents.com', isUpstream: true, reason }) as const
    expect(sharingRefusalCode(status('disabled'))).toBe('SHARING_DISABLED')
    expect(sharingRefusalCode(status('consent-required'))).toBe('SHARING_CONSENT_REQUIRED')
    expect(sharingRefusalCode(status('unavailable'))).toBe('SHARING_UNAVAILABLE')
    expect(isSharingRefusal(new Error('PAGE_SHARING_DISABLED: SHARING_DISABLED: off'))).toBe(true)
    expect(isSharingRefusal('SHARING_CONSENT_REQUIRED: moved')).toBe(true)
    expect(isSharingRefusal(new Error('PAGE_NOT_FOUND: nope'))).toBe(false)
  })
})

describe('resolveExistingShareTarget', () => {
  const DEFAULT = 'https://thecraftagents.com'
  const ALLOWED = ['thecraftagents.com', 'share.example.com']

  it('uses the URL recorded at upload time when its host is approved', () => {
    expect(resolveExistingShareTarget('https://share.example.com/', DEFAULT, 'https://share.example.com/s/abc', ALLOWED))
      .toEqual({ ok: true, baseUrl: 'https://share.example.com', legacy: false, trusted: true })
  })

  it('refuses a recorded https URL whose host is not approved (edited in an agent-writable file)', () => {
    expect(resolveExistingShareTarget('https://attacker.example', DEFAULT, 'https://thecraftagents.com/s/abc', ALLOWED)).toEqual({ ok: false })
  })

  it('uses the built-in default for records from before URLs were recorded', () => {
    expect(resolveExistingShareTarget(undefined, DEFAULT, 'https://thecraftagents.com/s/abc', ALLOWED))
      .toEqual({ ok: true, baseUrl: DEFAULT, legacy: true, trusted: true })
  })

  it('marks a legacy record whose link points elsewhere as untrusted (a 404 there proves nothing)', () => {
    expect(resolveExistingShareTarget(undefined, DEFAULT, 'http://localhost:8787/p/abc', ALLOWED))
      .toMatchObject({ ok: true, baseUrl: DEFAULT, legacy: true, trusted: false })
  })

  it('refuses a recorded URL that no longer validates instead of sending anything', () => {
    expect(resolveExistingShareTarget('http://thecraftagents.com', DEFAULT, undefined, ALLOWED)).toEqual({ ok: false })
    expect(resolveExistingShareTarget('https://share.example.com/?next=evil', DEFAULT, undefined, ALLOWED)).toEqual({ ok: false })
  })
})

describe('known hosts (where earlier links may be withdrawn)', () => {
  const now = 1_765_000_000_000
  const custom = buildShareDestination('session', 'https://share.example.com')

  it('remembers every confirmed host, also after turning sharing off', () => {
    let s = applySharingChange(undefined, 'session', true, 'thecraftagents.com', upstreamSession, true, now)
    s = applySharingChange(s, 'session', true, 'share.example.com', custom, true, now)
    expect(s.session?.knownHosts).toEqual(['thecraftagents.com', 'share.example.com'])
    s = applySharingChange(s, 'session', false, undefined, custom, true, now)
    expect(s.session).toEqual({ enabled: false, knownHosts: ['thecraftagents.com', 'share.example.com'] })
    // Remembering a host never allows uploads to it
    expect(evaluateShareKind('session', s, custom, true).enabled).toBe(false)
  })

  it('normalizes and caps the list', () => {
    const many = Array.from({ length: 30 }, (_, i) => `h${i}.example`)
    const s = normalizeSharingSettings({ pages: { enabled: false, knownHosts: [' A.example ', 'a.example', 7, ...many] } })
    expect(s.pages?.knownHosts?.length).toBe(20)
    expect(s.pages?.knownHosts).not.toContain(7 as never)
  })
})
