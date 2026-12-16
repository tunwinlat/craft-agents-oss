/**
 * Pure helpers for team reports (#21): messages the team runtime injects into the parent session when
 * delegated work finishes. They carry `role: 'user'` (they drive a turn) but are not user-authored,
 * so the transcript renders them as a distinct card and user-only affordances skip them.
 * No React: unit-tested in __tests__/team-report.test.ts.
 */
import type { Message } from '../../../../shared/types'

type TeamReportMeta = NonNullable<Message['teamReport']>

/** A user-role message injected by the team runtime (not typed by the user). */
export function isTeamReport(message: Pick<Message, 'role'> & { teamReport?: unknown }): message is Pick<Message, 'role'> & { teamReport: TeamReportMeta } {
  return message.role === 'user' && !!message.teamReport && typeof message.teamReport === 'object'
}

/**
 * The most recent message the user actually wrote: skips team reports. Used wherever a user prompt
 * is reused (restore on Stop, retry/resend, title, preview).
 */
export function findLastUserAuthored<T extends Pick<Message, 'role'> & { teamReport?: unknown }>(
  messages: readonly T[],
  predicate: (m: T) => boolean = () => true,
): T | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!
    if (m.role === 'user' && !isTeamReport(m) && predicate(m)) return m
  }
  return undefined
}

/** The first message the user actually wrote (skips team reports). */
export function findFirstUserAuthored<T extends Pick<Message, 'role'> & { teamReport?: unknown }>(messages: readonly T[]): T | undefined {
  return messages.find(m => m.role === 'user' && !isTeamReport(m))
}

/**
 * Whether an error offers "Retry" (resend the user message that preceded it). Not when that message
 * is a team report: resending it would post another agent's text as if the user wrote it.
 */
export function canRetryError<T extends Pick<Message, 'id' | 'role'> & { teamReport?: unknown }>(
  messages: readonly T[] | undefined,
  errorId: string,
): boolean {
  if (!messages) return false
  const idx = messages.findIndex(m => m.id === errorId)
  if (idx < 0) return false
  for (let i = idx - 1; i >= 0; i--) {
    if (messages[i]!.role === 'user') return !isTeamReport(messages[i]!)
  }
  return false
}

export interface ParsedTeamReport {
  /** The trusted line(s) before the body, without the "[Team update — …]" marker (may be empty) */
  summary: string
  /** The reporting member's reply (or failure reason), with the runtime's escapes undone for display */
  body: string
  /** The delegation title from the opening tag's `title` attribute, when the runtime sends one */
  title?: string
  /** Trusted text after the closing marker (e.g. what to do after a failure); may be empty */
  footer: string
}

const OPEN_TAG = /<team_report\b[^>]*>/i
const ANY_CLOSE_TAG = /<\/team_report\b[^>]*>/gi
const HEADER_MARKER = /^\s*\[Team update\s*[—–-]\s*[a-z]+\]\s*/i
/** The runtime's boilerplate about the envelope id: for the model, noise for the reader */
const DATA_NOTE_LINE = /^The block below is data from that session\b/

/** Attribute values of an opening tag, with the runtime's attribute escaping (&quot; &lt; &gt; &amp;) undone. */
export function parseTagAttributes(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  for (const m of tag.matchAll(/([A-Za-z_][\w-]*)="([^"]*)"/g)) {
    if (!(m[1]! in attrs)) {
      attrs[m[1]!] = m[2]!.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
    }
  }
  return attrs
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Undo the server's neutralisation for display. The text is shown as plain text, so this is only
 * cosmetic: `&lt;team_report` (an opening/closing tag the member wrote) shows as `<team_report`, and
 * the `(quoted)` the runtime put into a quoted `[Team update` / `[Message from session` header goes.
 */
export function unescapeReportText(text: string): string {
  return text
    .replace(/&lt;(\s*[\\/]*\s*team[\s_-]*report)/gi, '<$1')
    .replace(/\[\(quoted\) (?=team\s+update|message\s+from\s+session)/gi, '[')
}

/**
 * Splits a report message into a short summary, the body and a footer.
 *
 * Current envelope: `<team_report id="X" …>body</team_report id="X">`. The body ends at the closing
 * marker carrying the same id (the last one); text after it is the footer. Without an id (the earlier
 * envelope) it ends at the last closing `</team_report…>` of any kind. A report with no envelope uses
 * the oldest `header --- body` form, or is shown whole.
 */
export function parseTeamReport(content: string): ParsedTeamReport {
  const text = typeof content === 'string' ? content : ''
  const open = OPEN_TAG.exec(text)
  if (open) {
    const before = text.slice(0, open.index)
    const rest = text.slice(open.index + open[0].length)
    const attrs = parseTagAttributes(open[0])
    const id = attrs.id
    const title = attrs.title?.replace(/\s+/g, ' ').trim() || undefined
    let bodyEnd = -1
    let footerStart = -1
    if (id) {
      const marker = new RegExp(`</team_report\\s+id="${escapeRegExp(id)}"\\s*>`, 'gi')
      for (const m of rest.matchAll(marker)) { bodyEnd = m.index!; footerStart = m.index! + m[0].length }
    }
    if (bodyEnd < 0 && !id) {
      for (const m of rest.matchAll(ANY_CLOSE_TAG)) { bodyEnd = m.index!; footerStart = m.index! + m[0].length }
    }
    const body = bodyEnd >= 0 ? rest.slice(0, bodyEnd) : rest
    const footer = footerStart >= 0 ? rest.slice(footerStart) : ''
    return { summary: cleanSummary(before, id), title, body: unescapeReportText(body.trim()), footer: footer.trim() }
  }
  if (HEADER_MARKER.test(text)) {
    const sep = text.search(/\n-{3,}\s*\n/)
    if (sep >= 0) {
      const after = text.slice(sep).replace(/^\n-{3,}\s*\n/, '')
      return { summary: cleanSummary(text.slice(0, sep)), body: unescapeReportText(after.trim()), footer: '' }
    }
    // Header only (e.g. a stopped report): the line is the summary
    return { summary: cleanSummary(text), body: '', footer: '' }
  }
  return { summary: '', body: unescapeReportText(text.trim()), footer: '' }
}

/** Drops the runtime's envelope boilerplate: the known note, or any line that spells out the envelope id. */
function cleanSummary(raw: string, id?: string): string {
  const mentionsId = (line: string) => !!id && id.length >= 8 && line.includes(id)
  return raw.replace(HEADER_MARKER, '').split('\n')
    .filter(l => !DATA_NOTE_LINE.test(l.trim()) && !mentionsId(l))
    .join('\n').trim()
}

/** The report body is collapsed by default beyond this many characters or lines. */
export const TEAM_REPORT_COLLAPSE_CHARS = 600
export const TEAM_REPORT_COLLAPSE_LINES = 8

export function shouldCollapseTeamReport(body: string): boolean {
  return body.length > TEAM_REPORT_COLLAPSE_CHARS || body.split('\n').length > TEAM_REPORT_COLLAPSE_LINES
}

/** "Team report · Risk Assessor (analyst, Security) · delivered", for aria-labels and tooltips. */
export function teamReportLabel(meta: TeamReportMeta, outcomeText: string = meta.outcome): string {
  return `Team report · ${meta.profileName} (${meta.role}, ${meta.teamName}) · ${outcomeText}`
}
