/**
 * Whether the page header offers a Share button (#71).
 *
 * Publishing is opt-in. The button stays reachable while the opt-in is off (so the dialog can
 * explain why and link to Settings), but only when publishing is `available` at all (not removed
 * by the operator, valid destination). A page that is already published always keeps its button so
 * the public copy can be managed or unpublished. The server re-checks every upload regardless.
 *
 * Deliberately NOT `sharingEnabled || share`: that was upstream's pre-#71 rule.
 */
export function shouldOfferPageShare(sharingAvailable: boolean, config: { share?: unknown }): boolean {
  return sharingAvailable || Boolean(config.share)
}
