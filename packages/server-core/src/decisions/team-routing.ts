/**
 * Pre-turn team routing check via the decision model (feature toggle `teamRouting`).
 *
 * A chief session (no team selected) in a workspace with agent teams is told by its prompt to
 * assign work that fits a team, but prompt rules alone get skipped. Before each user turn the
 * model judges, from the team definitions alone (names, descriptions, member roles), whether the
 * request is work for one or more teams, and whether an exception applies (a quick question, the
 * user named who should do it, a continuation a brief could not carry). A fit without an exception
 * adds a one-turn `<system-reminder>` so the agent has to make the routing decision explicitly.
 * Advice only: nothing is assigned on the model's behalf.
 *
 * The decision model returns no text, so the reason in the hint is built from the answers (the
 * best-matching member and the team), never from model output. Nothing here knows any field: the
 * questions are generic and everything field-specific comes from the team definitions.
 *
 * After the request, a follow-up line says whether a team was assigned (`teamRoutingFollowUp`):
 * hinted, held back by an exception, or no fit. That is the data for tuning the thresholds.
 */

import type { DecisionRequest, DecisionResult } from '@craft-agent/shared/decisions'
import type { AgentTeam, TeamProfile } from '@craft-agent/shared/teams/types'
import { leadOf, membersOf } from '../sessions/teams-runtime'
import { FOREGROUND_MAX_DEADLINE_MS, openDecisionPoint, recordDecisionFollowUp, recordDecisionOutcome, type DecisionPointDeps } from './decision-point'

/** `fit:<slug>` at or above this means the team fits. */
export const TEAM_ROUTING_FIT_AT = 0.6
/** p(quick) + p(user_named) at or above this means no hint. */
export const TEAM_ROUTING_SKIP_EXCEPTION_AT = 0.5
/** p(continuing) at or above this adds the "may continue" clause. */
export const TEAM_ROUTING_CONTINUING_AT = 0.5
/** A role pick needs this probability to be named in the reason. */
export const TEAM_ROUTING_ROLE_MIN_P = 0.4
/** Teams offered (one question each, plus two); the rest are dropped and the drop is logged. */
export const TEAM_ROUTING_MAX_TEAMS = 16
/** Profiles offered per team, lead first. */
export const TEAM_ROUTING_MAX_PROFILES = 12
/** Teams named in one hint. */
export const TEAM_ROUTING_MAX_HINT_TEAMS = 3
/** The user's message is cut to this many characters. */
export const TEAM_ROUTING_MAX_MESSAGE_CHARS = 3_000
/** Only the end of the previous final reply is sent. */
export const TEAM_ROUTING_PREVIOUS_REPLY_CHARS = 1_200
/** Each team description is cut to this many characters. */
export const TEAM_ROUTING_MAX_DESCRIPTION_CHARS = 300
/** Each profile line is cut to this many characters. */
export const TEAM_ROUTING_MAX_PROFILE_CHARS = 160

/** A choice question takes at most this many options. */
const MAX_CHOICE_OPTIONS = 255
/** Names and roles in the hint are cut to this many characters. */
const MAX_HINT_NAME_CHARS = 80
const NONE = 'none'
const HANDLING = ['team_work', 'quick', 'user_named', 'continuing'] as const

export interface TeamRoutingProfile {
  id: string
  /** Display name (the job title, e.g. "Engineering Lead"). */
  name: string
  role: string
  description?: string
}

/** A team as offered to the model: profiles capped, lead first. */
export interface TeamRoutingCandidate {
  slug: string
  name: string
  description: string
  lead?: TeamRoutingProfile
  members: TeamRoutingProfile[]
}

export interface TeamRoutingTurn {
  message: string
  /** The last final assistant reply, if any. */
  previousReply?: string
}

export interface TeamRoutingVerdict {
  /** Teams at or above `TEAM_ROUTING_FIT_AT`, most likely first, at most `TEAM_ROUTING_MAX_HINT_TEAMS`. */
  teams: Array<{ slug: string; name: string; p: number; role?: string }>
  exception: 'none' | 'no_fit' | 'quick' | 'user_named' | 'continuing'
}

/** A routing answer, kept for the follow-up after the request (`teamRoutingFollowUp`). */
export interface TeamRoutingTrace {
  result: DecisionResult
  /** `null` when the model gave no usable answer. */
  verdict: TeamRoutingVerdict | null
  /** Whether the agent got the hint. */
  hinted: boolean
}

export interface TeamRoutingPick {
  hint: string | null
  /** `null` when the model was not asked or gave no answer. */
  trace: TeamRoutingTrace | null
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text)
const fitKey = (slug: string) => `fit:${slug}`
const roleKey = (slug: string, profileId: string) => `${slug}/${profileId}`

/**
 * Envelopes the app or other agents put on messages to a chief: team reports and the handover
 * notice (`[Team update — …`, see `buildReportMessage`) and send_agent_message (`[Message from
 * session "…`). These are not user requests to route.
 */
export function isAppGeneratedMessage(message: string): boolean {
  const text = message.trimStart()
  return text.startsWith('[Team update — ') || text.startsWith('[Message from session "')
}

/**
 * Whether a message should be checked at all: not empty, not a slash command, not hidden, not an
 * app or agent envelope, not the automatic resend after a source activation.
 */
export function wantsTeamRouting(message: string, options?: { hidden?: boolean } | null): boolean {
  const text = message.trim()
  // `options` may be null, not undefined (see `wantsSuggestion`).
  if (!text || text.startsWith('/') || options?.hidden) return false
  if (isAppGeneratedMessage(text)) return false
  return !/\n\n\[[\w.-]+ activated\]$/.test(text)
}

const toProfile = (profile: TeamProfile): TeamRoutingProfile => ({
  id: profile.id,
  name: profile.name?.trim() || profile.role,
  role: profile.role ?? '',
  ...(profile.description?.trim() ? { description: profile.description.trim() } : {}),
})

/**
 * Teams that can take an assignment (they have a lead profile), capped; each with its lead and
 * members capped at `TEAM_ROUTING_MAX_PROFILES`. Drops are logged.
 */
export function collectTeamRoutingCandidates(teams: readonly AgentTeam[], log?: (message: string) => void): TeamRoutingCandidate[] {
  // assign_team starts the lead: a team without one cannot take the work.
  const assignable = teams.filter(team => !!leadOf(team))
  if (assignable.length > TEAM_ROUTING_MAX_TEAMS) {
    log?.(`[team-routing] ${assignable.length} teams, offering the first ${TEAM_ROUTING_MAX_TEAMS}; dropped: ${assignable.slice(TEAM_ROUTING_MAX_TEAMS).map(t => t.slug).join(', ')}`)
  }
  return assignable.slice(0, TEAM_ROUTING_MAX_TEAMS).map(team => {
    const lead = leadOf(team)!
    return {
      slug: team.slug,
      name: team.name,
      description: team.description ?? '',
      lead: toProfile(lead),
      members: membersOf(team).slice(0, TEAM_ROUTING_MAX_PROFILES - 1).map(toProfile),
    }
  })
}

const profileLine = (profile: TeamRoutingProfile) =>
  clip([profile.name, profile.role !== profile.name ? profile.role : '', profile.description ?? ''].filter(Boolean).join(' — '), TEAM_ROUTING_MAX_PROFILE_CHARS)

const profilesOf = (candidate: TeamRoutingCandidate) => [...(candidate.lead ? [candidate.lead] : []), ...candidate.members]

/** Role options `<slug>/<profileId>`, at most 254 (plus `none`). */
function roleOptions(candidates: readonly TeamRoutingCandidate[]): Array<{ key: string; slug: string; profile: TeamRoutingProfile; text: string }> {
  const options: Array<{ key: string; slug: string; profile: TeamRoutingProfile; text: string }> = []
  for (const candidate of candidates) {
    for (const profile of profilesOf(candidate)) {
      if (options.length >= MAX_CHOICE_OPTIONS - 1) return options
      const title = profile.role && profile.role !== profile.name ? `${profile.name} (${profile.role})` : profile.name
      const text = `${clip(title, TEAM_ROUTING_MAX_PROFILE_CHARS)} on the "${clip(candidate.name, MAX_HINT_NAME_CHARS)}" team${profile.description ? `: ${clip(profile.description, TEAM_ROUTING_MAX_PROFILE_CHARS)}` : ''}`
      options.push({ key: roleKey(candidate.slug, profile.id), slug: candidate.slug, profile, text })
    }
  }
  return options
}

export function buildTeamRoutingRequest(turn: TeamRoutingTurn, candidates: readonly TeamRoutingCandidate[]): DecisionRequest {
  const previous = turn.previousReply?.trim()
  const questions: DecisionRequest['questions'] = {}
  for (const candidate of candidates) {
    const name = clip(candidate.name, MAX_HINT_NAME_CHARS)
    questions[fitKey(candidate.slug)] = {
      type: 'noul',
      instructions: `Are the specialists of the "${name}" team (team: ${candidate.slug} in state.teams) the right ones to do the work the user's message asks for? Judge by the team's description and its members' roles. Yes only when the message asks for work that falls within what this team does; a topic that is only mentioned does not count.`,
    }
  }
  questions.handling = {
    type: 'choice',
    instructions: "What kind of request is the user's message? Read it in light of the previous reply, if any.",
    criteria: {
      team_work: 'Work a team could take on: building or changing something, fixing a reported problem, research, analysis, a review or assessment, a plan or a document.',
      quick: 'A greeting or thanks, a short answer or lookup, a question about the assistant or the app, or an edit of a few lines.',
      user_named: 'The user says who should do it (the assistant itself, a particular team or person) or asks how to do it themselves.',
      continuing: 'It continues work already under way in this conversation and depends on details a short brief could not carry.',
    },
  }
  const roles = roleOptions(candidates)
  if (roles.length > 0) {
    const criteria: Record<string, string> = { [NONE]: 'None of these roles matches the work the message asks for.' }
    for (const option of roles) criteria[option.key] = option.text
    questions.role = {
      type: 'choice',
      instructions: 'Which one of these team members best fits the work the message asks for?',
      criteria,
    }
  }
  return {
    state: {
      message: clip(turn.message, TEAM_ROUTING_MAX_MESSAGE_CHARS),
      ...(previous ? { previous_assistant_reply: previous.length > TEAM_ROUTING_PREVIOUS_REPLY_CHARS ? `…${previous.slice(-TEAM_ROUTING_PREVIOUS_REPLY_CHARS)}` : previous } : {}),
      teams: candidates.map(candidate => ({
        team: candidate.slug,
        name: candidate.name,
        description: clip(candidate.description, TEAM_ROUTING_MAX_DESCRIPTION_CHARS),
        ...(candidate.lead ? { lead: profileLine(candidate.lead) } : {}),
        members: candidate.members.map(profileLine),
      })),
    },
    questions,
  }
}

/**
 * The model's answers as a verdict, or `null` without a `handling` answer. Only candidate teams
 * and their profiles count: other `fit:*` keys and an unknown `role` are dropped.
 */
export function readTeamRoutingAnswer(result: DecisionResult | null, candidates: readonly TeamRoutingCandidate[]): TeamRoutingVerdict | null {
  const handling = result?.answers.handling
  if (!result || !handling || handling.type !== 'choice') return null
  const p = (key: string) => handling.probabilities[key] ?? (handling.choice === key ? handling.confidence : 0)

  // The role pick, only when it names a candidate profile.
  const roleAnswer = result.answers.role
  let role: { slug: string; name: string } | undefined
  if (roleAnswer?.type === 'choice' && roleAnswer.choice !== NONE) {
    const rp = roleAnswer.probabilities[roleAnswer.choice] ?? roleAnswer.confidence
    const slash = roleAnswer.choice.indexOf('/')
    const slug = slash > 0 ? roleAnswer.choice.slice(0, slash) : ''
    const profileId = slash > 0 ? roleAnswer.choice.slice(slash + 1) : ''
    const profile = candidates.find(c => c.slug === slug) && profilesOf(candidates.find(c => c.slug === slug)!).find(pr => pr.id === profileId)
    if (profile && rp >= TEAM_ROUTING_ROLE_MIN_P) role = { slug, name: profile.name }
  }

  const teams: TeamRoutingVerdict['teams'] = []
  for (const candidate of candidates) {
    const answer = result.answers[fitKey(candidate.slug)]
    if (answer?.type !== 'noul' || answer.noul < TEAM_ROUTING_FIT_AT) continue
    teams.push({ slug: candidate.slug, name: candidate.name, p: answer.noul, ...(role?.slug === candidate.slug ? { role: role.name } : {}) })
  }
  teams.sort((a, b) => b.p - a.p)
  const fitting = teams.slice(0, TEAM_ROUTING_MAX_HINT_TEAMS)

  let exception: TeamRoutingVerdict['exception'] = 'none'
  const quick = p('quick')
  const userNamed = p('user_named')
  if (fitting.length === 0) exception = 'no_fit'
  else if (quick + userNamed >= TEAM_ROUTING_SKIP_EXCEPTION_AT) exception = userNamed > quick ? 'user_named' : 'quick'
  else if (p('continuing') >= TEAM_ROUTING_CONTINUING_AT) exception = 'continuing'
  return { teams: fitting, exception }
}

/** A name or role safe to put inside the hint's tag and quotes. */
export function sanitizeHintName(text: string): string {
  const clean = text.replace(/[<>]/g, '').replace(/"/g, "'").replace(/\s+/g, ' ').trim()
  return clean.length > MAX_HINT_NAME_CHARS ? `${clean.slice(0, MAX_HINT_NAME_CHARS - 1)}…` : clean
}

const joinTeams = (parts: string[]) => parts.length <= 1 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`

/** The one-turn hint, or `null` for no fit, a quick request or one the user assigned. */
export function formatTeamRoutingHint(verdict: TeamRoutingVerdict | null, opts: { busyTeams?: ReadonlySet<string> } = {}): string | null {
  if (!verdict || verdict.teams.length === 0) return null
  if (verdict.exception === 'no_fit' || verdict.exception === 'quick' || verdict.exception === 'user_named') return null
  const teams = verdict.teams.slice(0, TEAM_ROUTING_MAX_HINT_TEAMS)
  const parts = teams.map(team => {
    const reason = team.role && sanitizeHintName(team.role) ? `work for its ${sanitizeHintName(team.role)}` : 'work matching its description'
    return `the "${sanitizeHintName(team.name)}" team (${reason})`
  })
  let text = teams.length === 1
    ? `Routing check: this request fits ${parts[0]}.`
    : `Routing check: this request spans ${joinTeams(parts)}.`
  if (verdict.exception === 'continuing') {
    text += ' It may continue work already under way in this conversation; if a brief cannot carry it, that exception applies.'
  }
  for (const team of teams) {
    if (opts.busyTeams?.has(team.slug)) {
      text += ` The "${sanitizeHintName(team.name)}" team is already working on an assignment from you; if this adds to it, send it there with send_agent_message.`
    }
  }
  text += teams.length === 1
    ? ' Assign it with assign_team unless an exception in <agent_teams> applies; if you take one, tell the user first.'
    : ' Give each team its part with assign_team unless an exception in <agent_teams> applies; if you take one, tell the user first.'
  return `<system-reminder>${text}</system-reminder>`
}

/** Whether the request fits a team and the hint to add to the turn. Never throws. */
export async function pickTeamRouting(
  turn: TeamRoutingTurn,
  teams: readonly AgentTeam[],
  deps: DecisionPointDeps & { sessionId?: string; busyTeams?: ReadonlySet<string> } = {},
): Promise<TeamRoutingPick> {
  const nothing: TeamRoutingPick = { hint: null, trace: null }
  try {
    const message = turn.message.trim()
    if (!message) return nothing
    const candidates = collectTeamRoutingCandidates(teams, deps.log)
    if (candidates.length === 0) return nothing
    const { busyTeams, ...pointDeps } = deps
    // The turn start waits for this answer.
    const decide = await openDecisionPoint({ ...pointDeps, feature: 'teamRouting', record: 'team_routing', maxDeadlineMs: FOREGROUND_MAX_DEADLINE_MS })
    if (!decide) return nothing
    const request = buildTeamRoutingRequest({ ...turn, message }, candidates)
    const result = await decide(request, { teams: candidates.length, profiles: candidates.reduce((n, c) => n + profilesOf(c).length, 0) })
    if (!result) return nothing
    const verdict = readTeamRoutingAnswer(result, candidates)
    const hint = formatTeamRoutingHint(verdict, { busyTeams })
    if (!verdict || !hint) {
      const reason = !verdict ? 'no_answer' : verdict.exception
      recordDecisionOutcome(result, { action: 'none', changed: false, detail: { reason } })
      return { hint: null, trace: { result, verdict, hinted: false } }
    }
    const busy = verdict.teams.filter(team => busyTeams?.has(team.slug)).length
    recordDecisionOutcome(result, {
      action: `hint:team:${verdict.teams.map(team => team.slug).join('+')}`,
      changed: true,
      detail: { ...(verdict.exception === 'continuing' ? { continuing: true } : {}), ...(busy ? { busy } : {}) },
    })
    return { hint, trace: { result, verdict, hinted: true } }
  } catch (error) {
    deps.log?.(`[decision:team_routing] failed: ${error instanceof Error ? error.message : String(error)}`)
    return nothing
  }
}

/**
 * Record whether the request then assigned a team: `hint_assigned`/`hint_unassigned`,
 * `held_back_assigned`/`held_back_unassigned` (teams fitted but an exception held the hint back),
 * `none_assigned`/`none_unassigned` (no fit or no answer). "Assigned" means one of the hinted or
 * fitting teams for the first two, any team for the last.
 */
export function teamRoutingFollowUp(trace: TeamRoutingTrace, assigned: ReadonlySet<string>): void {
  const teams = trace.verdict?.teams.map(team => team.slug) ?? []
  const state = trace.hinted ? 'hint' : teams.length > 0 ? 'held_back' : 'none'
  const hit = state === 'none' ? assigned.size > 0 : teams.some(slug => assigned.has(slug))
  recordDecisionFollowUp(trace.result, { result: `${state}_${hit ? 'assigned' : 'unassigned'}`, detail: { teams, assigned: [...assigned] } })
}
