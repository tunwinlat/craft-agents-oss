import { describe, expect, it } from 'bun:test'
import {
  getAppDeepLinkSchemes,
  getPrimaryDeepLinkScheme,
  isAppDeepLinkProtocol,
  normalizeConfiguredDeepLinkScheme,
} from '../branding'

describe('deep-link schemes', () => {
  it('uses muskeghub as the primary scheme and still recognises the legacy craftagents scheme', () => {
    expect(getPrimaryDeepLinkScheme(undefined)).toBe('muskeghub')
    expect(getAppDeepLinkSchemes(undefined)).toEqual(['muskeghub', 'craftagents'])
    expect(isAppDeepLinkProtocol('craftagents:', undefined)).toBe(true)
    expect(isAppDeepLinkProtocol('CraftAgents:', undefined)).toBe(true)
  })

  it('accepts a well-formed dev override as the primary scheme', () => {
    expect(normalizeConfiguredDeepLinkScheme(' MuskegHub2 ')).toBe('muskeghub2')
    expect(normalizeConfiguredDeepLinkScheme('muskeghub2://')).toBe('muskeghub2')
    expect(getPrimaryDeepLinkScheme('muskeghub2')).toBe('muskeghub2')
  })

  it.each(['http', 'https', 'HTTPS', 'file', 'javascript', 'data', 'about', 'mailto', 'craftagents', 'craftagents://'])(
    'ignores the reserved override %p',
    (scheme) => {
      expect(normalizeConfiguredDeepLinkScheme(scheme)).toBeUndefined()
      expect(getPrimaryDeepLinkScheme(scheme)).toBe('muskeghub')
      expect(getAppDeepLinkSchemes(scheme)).toEqual(['muskeghub', 'craftagents'])
    },
  )

  it('never treats web or script schemes as app links, whatever the override says', () => {
    for (const scheme of ['https', 'http', 'file', 'javascript']) {
      expect(isAppDeepLinkProtocol(`${scheme}:`, scheme)).toBe(false)
    }
  })

  it.each(['', '  ', 'ab', '1abc', 'my scheme', 'muskeg_hub', 'x/y', 'muskeghub;rm'])('ignores the malformed override %p', (scheme) => {
    expect(normalizeConfiguredDeepLinkScheme(scheme)).toBeUndefined()
  })
})
