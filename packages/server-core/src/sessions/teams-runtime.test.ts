import { describe, expect, it } from 'bun:test'
import type { AgentTeam, TeamProfile } from '@craft-agent/shared/teams/types'
import {
  buildAssignmentMessage, buildChiefContext, buildProfileContext, buildReportMessage, delegationTitle, describeTeams,
  formatTranscript, isDelegationStalled, resolveProfile, resolveTeam, STALL_GRACE_MS,
} from './teams-runtime'

const profile = (id: string, role: string, extra: Partial<TeamProfile> = {}): TeamProfile => ({
  id, name: id.toUpperCase(), role, sources: [], skills: [], instructions: `Instructions for ${id}`, path: `/t/${id}.md`, ...extra,
})

const team: AgentTeam = {
  slug: 'cyber-security', name: 'Cyber Security', description: 'Security reviews', icon: '🛡️', lead: 'lead',
  charter: 'Find real risks.', path: '/t',
  profiles: [
    profile('lead', 'Security Lead', { model: 'opus' }),
    profile('pentester', 'Penetration Tester', { description: 'Finds exploitable bugs' }),
    profile('analyst', 'Threat Analyst'),
  ],
}

describe('resolving teams and profiles', () => {
  it('matches slugs, names and roles loosely', () => {
    expect(resolveTeam([team], 'cyber-security')?.slug).toBe('cyber-security')
    expect(resolveTeam([team], 'Cyber Security')?.slug).toBe('cyber-security')
    expect(resolveTeam([team], 'cyber')?.slug).toBe('cyber-security')
    expect(resolveTeam([team], 'marketing')).toBeUndefined()
    expect(resolveProfile(team, 'pentester')?.id).toBe('pentester')
    expect(resolveProfile(team, 'Threat Analyst')?.id).toBe('analyst')
    expect(resolveProfile(team, 'penetration')?.id).toBe('pentester')
  })
})

describe('contexts', () => {
  it('a lead learns its members and how delegation works', () => {
    const text = buildProfileContext({ team, profile: team.profiles[0]!, skills: [{ slug: 'tm', name: 'Threat model', description: 'STRIDE', path: '/s/tm/SKILL.md' }] })
    expect(text).toContain('**LEAD** — Security Lead — on the "Cyber Security" team')
    expect(text).toContain('You lead this team')
    expect(text).toContain('"pentester": PENTESTER — Penetration Tester — Finds exploitable bugs')
    expect(text).toContain('delegate_to_member')
    expect(text).toContain('Threat model: STRIDE (/s/tm/SKILL.md)')
    expect(text).toContain('Find real risks.')
  })

  it('a member learns who it reports to, and no member list', () => {
    const text = buildProfileContext({ team, profile: team.profiles[1]!, skills: [], assignedBy: { sessionId: 's-lead', name: 'Lead session' } })
    expect(text).toContain('You are a member of this team')
    expect(text).toContain('session "Lead session" (id s-lead)')
    expect(text).not.toContain('Your team members')
  })

  it('the chief sees every team', () => {
    expect(buildChiefContext([team])).toContain('Cyber Security (team: "cyber-security")')
    expect(describeTeams([])).toContain('no agent teams')
  })

  it('the chief is told to prefer a fitting team over built-in subagents, in any field', () => {
    const other: AgentTeam = { ...team, slug: 'marketing', name: 'Marketing', description: 'Campaigns and copy', lead: 'lead' }
    const text = buildChiefContext([team, other])
    expect(text).toContain('Marketing (team: "marketing") — Campaigns and copy')
    expect(text).toContain('## Choosing who does the work')
    expect(text).toContain('A fitting team is the default')
    expect(text).toContain('rather than doing it yourself or with built-in subagent tools')
    expect(text).toContain('not a reason to skip a fitting team')
    expect(text).toContain('tell the user in your first reply, before starting the work')
    // Routing guidance must not be tied to any one team's domain.
    const guidance = text.slice(text.indexOf('## Choosing who does the work'))
    expect(guidance).not.toMatch(/security|software|code review|marketing/i)
  })

  it('a lead is told to prefer members over built-in subagents', () => {
    const text = buildProfileContext({ team, profile: team.profiles[0]!, skills: [] })
    expect(text).toContain('rather than to a built-in subagent tool')
  })

  it('a lead uses members by default, gets work checked independently, and reports who did what, in any field', () => {
    const text = buildProfileContext({ team, profile: team.profiles[0]!, skills: [] })
    expect(text).toContain('## Using your members')
    expect(text).toContain('Your members are the default for the work their roles cover')
    expect(text).toContain('not a reason to skip the member whose role covers it')
    expect(text).toContain('checked by a member other than the one who produced it')
    expect(text).toContain('say which member did what')
    const guidance = text.slice(text.indexOf('## Using your members'))
    expect(guidance).not.toMatch(/security|software|code|engineer|marketing|finance/i)
  })

  it('members get no lead guidance', () => {
    const text = buildProfileContext({ team, profile: team.profiles[1]!, skills: [] })
    expect(text).not.toContain('## Using your members')
  })
})

describe('messages', () => {
  it('assignment and handover messages', () => {
    const member = buildAssignmentMessage({ kind: 'member', from: { sessionId: 'p1', name: 'Lead', role: 'Security Lead', teamName: 'Cyber Security' }, task: 'Scan the API' })
    expect(member).toContain('[Assignment from your team lead — Security Lead (Cyber Security)]')
    expect(member).toContain('delivered to session p1 automatically')
    const handover = buildAssignmentMessage({ kind: 'handover', from: { sessionId: 'c', name: 'Chief' }, task: 'Write the report', summary: 'Scan done' })
    expect(handover).toContain('## Work so far\nScan done')
  })

  it('reports: delivered (truncated when long), failed, stopped', () => {
    const base = { sessionId: 's1', sessionName: 'n', profileName: 'Ada', role: 'Researcher', teamName: 'Trivia', title: 'Q1' }
    expect(buildReportMessage({ ...base, outcome: 'delivered', text: 'Canberra' })).toContain('[Team update — delivered] Ada (Researcher, Trivia) finished "Q1"')
    const long = buildReportMessage({ ...base, outcome: 'delivered', text: 'x'.repeat(20_000) })
    expect(long).toContain('truncated — read_session with sessionId "s1"')
    expect(long.length).toBeLessThan(13_000)
    expect(buildReportMessage({ ...base, outcome: 'failed', text: 'model not found' })).toContain('[Team update — FAILED]')
    expect(buildReportMessage({ ...base, outcome: 'failed', text: 'model not found' })).toContain('Reason: model not found')
    expect(buildReportMessage({ ...base, outcome: 'stopped' })).toContain('[Team update — stopped]')
  })

  it('transcripts and titles', () => {
    const t = formatTranscript('S', [
      { role: 'user', content: 'Do it' },
      { role: 'tool', toolName: 'Bash', toolInput: { command: 'ls' } },
      { role: 'assistant', content: 'Done', isIntermediate: false },
      { role: 'assistant', content: 'hidden', hidden: true },
    ])
    expect(t).toContain('## USER\nDo it')
    expect(t).toContain('• tool Bash {"command":"ls"}')
    expect(t).toContain('## ASSISTANT\nDone')
    expect(t).not.toContain('hidden')
    expect(delegationTitle(undefined, 'First line\nsecond')).toBe('First line')
    expect(delegationTitle('x'.repeat(80), '')).toHaveLength(60)
  })
})

describe('stall detection', () => {
  const delegation = { kind: 'member' as const, title: 't', task: 't', status: 'running' as const, startedAt: 0, updatedAt: 1_000 }
  it('only idle, unqueued running work past the grace period is stalled', () => {
    const now = 1_000 + STALL_GRACE_MS + 1
    expect(isDelegationStalled({ delegation, isProcessing: false, queuedMessages: 0, now })).toBe(true)
    expect(isDelegationStalled({ delegation, isProcessing: true, queuedMessages: 0, now })).toBe(false)
    expect(isDelegationStalled({ delegation, isProcessing: false, queuedMessages: 1, now })).toBe(false)
    expect(isDelegationStalled({ delegation, isProcessing: false, queuedMessages: 0, now: 2_000 })).toBe(false)
    expect(isDelegationStalled({ delegation: { ...delegation, status: 'delivered' }, isProcessing: false, queuedMessages: 0, now })).toBe(false)
  })

  it('is never stalled while background work it launched is running (#23)', () => {
    const delegation = { kind: 'member' as const, title: 't', task: 't', status: 'running' as const, startedAt: 0, updatedAt: 1_000 }
    const now = 1_000 + STALL_GRACE_MS + 1
    expect(isDelegationStalled({ delegation, isProcessing: false, queuedMessages: 0, now, backgroundWorkRunning: 1 })).toBe(false)
    expect(isDelegationStalled({ delegation, isProcessing: false, queuedMessages: 0, now, backgroundWorkRunning: 0 })).toBe(true)
  })
})
