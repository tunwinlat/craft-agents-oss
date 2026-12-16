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
  /** The line(s) before the body, without the leading "[Team update — …]" marker (may be empty) */
  summary: string
  /** The reporting member's reply (or failure reason) */
  body: string
}

const OPEN_TAG = /<team_report\b[^>]*>/i
const CLOSE_TAG = /<\/team_report\s*>/gi
const HEADER_MARKER = /^\s*\[Team update\s*[—–-]\s*[a-z]+\]\s*/i

/**
 * Splits a report message into a short summary and the body. Understands the envelope
 * (`…<team_report …>body</team_report>`), and the older plain format (header, `---`, body); anything
 * else is shown whole as the body. The opening tag is the first one and the closing tag the LAST one,
 * so a reply that quotes `</team_report>` itself stays inside the body.
 */
export function parseTeamReport(content: string): ParsedTeamReport {
  const text = typeof content === 'string' ? content : ''
  const open = OPEN_TAG.exec(text)
  if (open) {
    const before = text.slice(0, open.index)
    const rest = text.slice(open.index + open[0].length)
    let closeAt = -1
    for (const m of rest.matchAll(CLOSE_TAG)) closeAt = m.index!
    const body = closeAt >= 0 ? rest.slice(0, closeAt) : rest
    return { summary: cleanSummary(before), body: body.trim() }
  }
  if (HEADER_MARKER.test(text)) {
    const sep = text.search(/\n-{3,}\s*\n/)
    if (sep >= 0) {
      const after = text.slice(sep).replace(/^\n-{3,}\s*\n/, '')
      return { summary: cleanSummary(text.slice(0, sep)), body: after.trim() }
    }
    return { summary: '', body: text.replace(HEADER_MARKER, '').trim() }
  }
  return { summary: '', body: text.trim() }
}

function cleanSummary(raw: string): string {
  return raw.replace(HEADER_MARKER, '').trim()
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
