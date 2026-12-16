import { describe, expect, it } from 'bun:test'
import { shouldOfferPageShare } from './page-share-gate'

describe('shouldOfferPageShare (#71)', () => {
  it('hides Share when publishing is unavailable and the page is not published', () => {
    expect(shouldOfferPageShare(false, {})).toBe(false)
  })
  it('offers Share (opt-in prompt) when available, even if the user has not enabled it', () => {
    expect(shouldOfferPageShare(true, {})).toBe(true)
  })
  it('keeps Share for an already-published page so it can be unpublished', () => {
    expect(shouldOfferPageShare(false, { share: { url: 'https://example.test/p' } })).toBe(true)
  })
})
