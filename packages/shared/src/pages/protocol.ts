/**
 * Pages postMessage bridge protocol identifiers — the single source of truth.
 *
 * `muskeg-pages/v1` is the current, documented protocol new pages use.
 * `craft-pages/v1` is the legacy name from before the Muskeg Hub rename. Pages
 * already saved on disk (and published copies) still speak it, so every host
 * keeps ACCEPTING it, and replies in whichever protocol the page used (never
 * both: a page that ignores the protocol field would process every message
 * twice).
 *
 * The wire shape of the two protocols is identical; only the `protocol`
 * string differs. Accepting the legacy name widens nothing else: origin,
 * source, nonce and message-shape checks are protocol-independent.
 *
 * Pure (no DOM/Node imports) so hosts, the share/artifact shims and tests can
 * all import it.
 */

/** Current protocol — what docs, scaffolds and new pages use. */
export const PAGES_PROTOCOL = 'muskeg-pages/v1' as const

/** Legacy protocol — accepted from existing pages, answered in kind. */
export const PAGES_PROTOCOL_LEGACY = 'craft-pages/v1' as const

/** Every protocol string a host accepts (closed set, current first). */
export const PAGES_PROTOCOLS = [PAGES_PROTOCOL, PAGES_PROTOCOL_LEGACY] as const

export type PagesProtocol = (typeof PAGES_PROTOCOLS)[number]

/**
 * Exact-match check against the closed set (no trimming, case-folding or
 * prefix matching). A type guard on `unknown`, so callers get the canonical
 * constant type back — never reflect an arbitrary page-supplied string.
 */
export function isPagesProtocol(value: unknown): value is PagesProtocol {
  return value === PAGES_PROTOCOL || value === PAGES_PROTOCOL_LEGACY
}
