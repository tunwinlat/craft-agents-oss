/**
 * Trust gate for deep links that reach the renderer (RPC `deeplink.NAVIGATE`).
 *
 * Main marks each link `trusted: true` when the app itself opened it, and `trusted: false` when it
 * came from outside (the OS `open-url` event, a second instance, a page in the in-app browser). Any
 * web page can fire an outside link, so for those the renderer:
 * - follows view routes as usual (they only change what's shown);
 * - drops the params that could raise permissions, run something or send a message
 *   (`mode`, `send`, `workdir`, `systemPrompt`), even if main already removed them;
 * - never changes a session's permission mode (`set-mode`);
 * - asks the user before any other action (create, rename, delete, flag, sign in, copy).
 * A link without a `trusted` field counts as untrusted.
 */
import { parseRoute } from '../../shared/route-parser'
import type { DeepLinkNavigation } from '../../shared/types'

/** The deep-link payload, with `trusted` optional so a payload from an older main is untrusted. */
export type IncomingDeepLink = Omit<DeepLinkNavigation, 'trusted'> & { trusted?: boolean }

/** Params an untrusted link may never set. */
export const UNTRUSTED_IGNORED_PARAMS = ['mode', 'send', 'workdir', 'systemPrompt'] as const

/** Actions an untrusted link may never run, even after confirmation. */
const UNTRUSTED_BLOCKED_ACTIONS = new Set(['set-mode'])

export type DeepLinkPlan =
  /** Follow the route without asking. */
  | { kind: 'navigate'; route: string }
  /** Ask the user first; follow `route` (already stripped of ignored params) only if they agree. */
  | { kind: 'confirm'; route: string; action: string; id?: string; details: DeepLinkDetails }
  /** Don't follow the link. */
  | { kind: 'drop'; reason: 'blocked-action' }

/** What a confirmed action would apply, for the confirmation dialog (plain text, already shortened). */
export interface DeepLinkDetails {
  /** new-session: the session name; rename-session: the new name */
  name?: string
  /** new-session: first line of the text put in the input box */
  input?: string
}

/** Longest name or input line the dialog shows, in characters. */
export const DETAIL_MAX_CHARS = 120

// Bidi overrides/isolates and other invisible format characters could make the text read differently
// from what it is; C0/C1 controls have no business in a one-line summary.
const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g

/** One display line: first line only, invisible/control characters removed, at most `max` characters. */
export function summarizeText(text: string, max = DETAIL_MAX_CHARS): string {
  const firstLine = text.split(/\r\n|\r|\n/, 1)[0] ?? ''
  const clean = firstLine.replace(UNSAFE_CHARS, '').trim()
  const chars = Array.from(clean)
  const more = chars.length > max || firstLine.length < text.trimEnd().length
  return chars.slice(0, max).join('') + (more ? '…' : '')
}

function detailsFor(action: string, params: Record<string, string>): DeepLinkDetails {
  const details: DeepLinkDetails = {}
  if ((action === 'new-session' || action === 'rename-session') && params.name) details.name = summarizeText(params.name)
  if (action === 'new-session' && params.input) details.input = summarizeText(params.input)
  return details
}

/**
 * Which untrusted link the dialog asks about. The first one stays until the user answers; links
 * arriving meanwhile are dropped, so a page can't swap a harmless request for a destructive one
 * under the user's pointer.
 */
export function keepPendingLink<T>(current: T | null, incoming: T): T {
  return current ?? incoming
}

/** The route string a deep link asks for, as the renderer has always built it. */
export function deepLinkRoute(nav: IncomingDeepLink): string | null {
  if (nav.view) return nav.view
  if (!nav.action) return null
  let route = `action/${nav.action}`
  if (nav.actionParams?.id) route += `/${nav.actionParams.id}`
  const otherParams = { ...nav.actionParams }
  delete otherParams.id
  if (Object.keys(otherParams).length > 0) route += `?${new URLSearchParams(otherParams).toString()}`
  return route
}

function actionRoute(name: string, id: string | undefined, params: Record<string, string>): string {
  const query = new URLSearchParams(params).toString()
  return `action/${name}${id ? `/${id}` : ''}${query ? `?${query}` : ''}`
}

/** Decide what to do with a deep link, given where it came from. */
export function planDeepLink(nav: IncomingDeepLink): DeepLinkPlan | null {
  const route = deepLinkRoute(nav)
  if (!route) return null
  if (nav.trusted === true) return { kind: 'navigate', route }

  // Judge the route itself, not the field it came in: a `view` can also spell an action route.
  const parsed = parseRoute(route)
  if (!parsed || parsed.type !== 'action') return { kind: 'navigate', route }
  if (UNTRUSTED_BLOCKED_ACTIONS.has(parsed.name)) return { kind: 'drop', reason: 'blocked-action' }

  const params = { ...parsed.params }
  for (const key of UNTRUSTED_IGNORED_PARAMS) delete params[key]
  return {
    kind: 'confirm',
    route: actionRoute(parsed.name, parsed.id, params),
    action: parsed.name,
    id: parsed.id,
    details: detailsFor(parsed.name, params),
  }
}
