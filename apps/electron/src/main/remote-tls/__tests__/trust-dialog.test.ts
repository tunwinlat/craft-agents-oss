import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildTrustDialog, TRUST_BUTTON_INDEX } from '../trust-dialog'

const en = JSON.parse(
  readFileSync(join(import.meta.dir, '..', '..', '..', '..', '..', '..', 'packages', 'shared', 'src', 'i18n', 'locales', 'en.json'), 'utf-8'),
) as Record<string, string>

// Minimal {{name}} interpolation, as i18next does it.
const t = (key: string, options: Record<string, unknown> = {}) => {
  const text = en[key]
  if (text === undefined) throw new Error(`missing locale key ${key}`)
  return text.replace(/\{\{(\w+)\}\}/g, (_m, name: string) => String(options[name] ?? ''))
}

const FP = 'AA:'.repeat(31) + 'AA'
const PREV = 'BB:'.repeat(31) + 'BB'

describe('buildTrustDialog', () => {
  it('shows the endpoint and fingerprint for a first-time certificate', () => {
    const d = buildTrustDialog({ endpoint: 'server.example.com:443', changed: false, fingerprint256: FP, authorizationError: 'DEPTH_ZERO_SELF_SIGNED_CERT' }, t)
    expect(d.message).toContain('server.example.com:443')
    expect(d.detail).toContain(FP)
    expect(d.detail).toContain('DEPTH_ZERO_SELF_SIGNED_CERT')
  })

  it('shows both fingerprints for a changed certificate', () => {
    const d = buildTrustDialog({ endpoint: 'server.example.com:443', changed: true, fingerprint256: FP, previousFingerprint256: PREV }, t)
    expect(d.detail).toContain(FP)
    expect(d.detail).toContain(PREV)
    expect(d.title).toBe(en['remoteTls.changed.title'])
  })

  it('makes declining the default and the Escape choice; trusting needs a deliberate click', () => {
    for (const changed of [false, true]) {
      const d = buildTrustDialog({ endpoint: 'e:1', changed, fingerprint256: FP }, t)
      expect(d.defaultId).toBe(0)
      expect(d.cancelId).toBe(0)
      expect(TRUST_BUTTON_INDEX).toBe(1)
      expect(d.buttons[0]).toBe(en['remoteTls.cancelButton'])
      expect(d.buttons[TRUST_BUTTON_INDEX]).toBe(en[changed ? 'remoteTls.changed.trustButton' : 'remoteTls.untrusted.trustButton'])
    }
  })
})
