import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentTeam } from '@craft-agent/shared/teams/types'
import { saveSession } from '../../../shared/src/sessions/storage.ts'
import * as teamRouting from '../decisions/team-routing.ts'
import { SessionManager, createManagedSession } from './SessionManager.ts'
import { buildReportMessage } from './teams-runtime.ts'

const HINT = '<system-reminder>Routing check: this request fits the "Field Research" team (work for its Field Ecologist). Assign it with assign_team unless an exception in <agent_teams> applies; if you take one, tell the user first.</system-reminder>'

const TEAMS: AgentTeam[] = [{
  slug: 'field-research', name: 'Field Research', description: 'Ecological field surveys', lead: 'pi', charter: '', path: '/ws/teams/field-research',
  profiles: [
    { id: 'pi', name: 'Principal Investigator', role: 'Study design', sources: [], skills: [], instructions: '', path: '/p/pi.md' },
    { id: 'ecologist', name: 'Field Ecologist', role: 'Surveys', sources: [], skills: [], instructions: '', path: '/p/eco.md' },
  ],
}]

const trace = () => ({ result: {} as never, verdict: { exception: 'none' as const, teams: [{ slug: 'field-research', name: 'Field Research', p: 0.9 }] }, hinted: true })

// The team routing check runs only before turns of interactive chief sessions in a workspace with
// teams, never blocks a turn, and its hint reaches the agent as turn context.
describe('team routing gate', () => {
  let tmpRoot: string
  let sm: SessionManager
  let features: Set<string>
  let teamsLoaded: number
  let teams: AgentTeam[]
  let pick: ReturnType<typeof spyOn<typeof teamRouting, 'pickTeamRouting'>>

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-team-routing-'))
    sm = new SessionManager()
    features = new Set(['teamRouting'])
    teamsLoaded = 0
    teams = TEAMS
    // Hermetic: never read the developer's decision-layer settings or teams.
    ;(sm as any).decisionFeatureActive = (feature: string) => features.has(feature)
    ;(sm as any).loadTeamsSafe = () => { teamsLoaded++; return teams }
    ;(sm as any).persistSession = () => {}
    ;(sm as any).flushSession = async () => {}
    sm.setEventSink(() => {})
    pick = spyOn(teamRouting, 'pickTeamRouting').mockImplementation(async () => ({ hint: HINT, trace: trace() }))
  })

  afterEach(() => {
    mock.restore()
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  function session(id: string) {
    const workspace = { id: 'ws-test', name: 'Test Workspace', rootPath: tmpRoot, createdAt: Date.now() }
    const managed = createManagedSession({ id, name: id }, workspace as never, { messagesLoaded: true })
    ;(sm as unknown as { sessions: Map<string, unknown> }).sessions.set(id, managed)
    return managed
  }

  const preTurn = (managed: unknown, message: string, options?: unknown, turn?: unknown) =>
    (sm as any).startPreTurnDecisions(managed, message, options, turn) as Promise<{ thinkingOverride: unknown; suggestionHint: unknown; routingHint: string | null }> | null

  it('asks for a chief session and returns the hint, with the previous reply and busy teams', async () => {
    const chief = session('chief')
    chief.messages.push({ id: 'a1', role: 'assistant', content: 'Here is the plan.', timestamp: 1 } as never)
    const child = session('child')
    child.parentSessionId = 'chief'
    child.team = { teamSlug: 'field-research', profileId: 'pi' }
    child.delegation = { kind: 'team', title: 't', task: 't', status: 'running', startedAt: 1, updatedAt: 1 }
    const done = session('done-child')
    done.parentSessionId = 'chief'
    done.team = { teamSlug: 'legal', profileId: 'gc' }
    done.delegation = { kind: 'team', title: 't', task: 't', status: 'delivered', startedAt: 1, updatedAt: 1 }

    const answer = await preTurn(chief, 'Plan a wetland bird survey for May')
    expect(answer).toEqual({ thinkingOverride: null, suggestionHint: null, routingHint: HINT })
    expect(pick).toHaveBeenCalledTimes(1)
    const [turn, passedTeams, deps] = pick.mock.calls[0]!
    expect(turn).toEqual({ message: 'Plan a wetland bird survey for May', previousReply: 'Here is the plan.' })
    expect(passedTeams).toBe(TEAMS)
    expect(deps).toMatchObject({ sessionId: 'chief' })
    expect([...deps!.busyTeams!]).toEqual(['field-research'])
    expect(chief.turnRoutingHint).toBe(HINT)
    expect(chief.teamRoutingTrace?.trace.hinted).toBe(true)
  })

  describe('makes no call', () => {
    const cases: Array<[string, (m: ReturnType<typeof createManagedSession>) => void, string?, unknown?]> = [
      ['a hidden session', m => { m.hidden = true }],
      ['a mini session', m => { m.systemPromptPreset = 'mini' }],
      ['an automation session', m => { m.triggeredBy = { automationName: 'a' } as never }],
      ['a task run', m => { m.taskRunId = 'run-1' }],
      ['a task session', m => { m.taskSlug = 'task-1' }],
      ['an unattended session', m => { m.unattended = true }],
      ['a team session', m => { m.team = { teamSlug: 'field-research', profileId: 'pi' } }],
      ['a delegated session', m => { m.delegation = { kind: 'team', title: 't', task: 't', status: 'running', startedAt: 1, updatedAt: 1 } }],
      ['an empty message', () => {}, '   '],
      ['a slash command', () => {}, '/compact'],
      ['a hidden message', () => {}, 'background task finished', { hidden: true }],
      ['a team report', () => {}, buildReportMessage({ sessionId: 's', sessionName: 's', profileName: 'P', role: 'r', teamName: 'T', title: 'x', outcome: 'delivered', text: 'ok' })],
      ['a message from another session', () => {}, '[Message from session "s2" (Notes)]\nUse send_agent_message with sessionId "s2" to reply.\n\n---\n\nhi'],
    ]
    for (const [name, setup, message = 'Plan a wetland bird survey', options] of cases) {
      it(`for ${name}`, async () => {
        const managed = session(`s-${name.replace(/\W+/g, '-')}`)
        setup(managed)
        const answer = await preTurn(managed, message, options)
        expect(answer?.routingHint ?? null).toBeNull()
        expect(pick).not.toHaveBeenCalled()
        // The teams are read only once every cheaper check passed.
        expect(teamsLoaded).toBe(0)
      })
    }

    it('when the toggle is off', async () => {
      features.clear()
      expect(await preTurn(session('off'), 'Plan a wetland bird survey')).toBeNull()
      expect(pick).not.toHaveBeenCalled()
      expect(teamsLoaded).toBe(0)
    })

    it('in a workspace without teams', async () => {
      teams = []
      expect(await preTurn(session('no-teams'), 'Plan a wetland bird survey')).toBeNull()
      expect(pick).not.toHaveBeenCalled()
    })

    it('on a source-activation resend', async () => {
      const managed = session('resend')
      managed.turnRoutingHint = HINT
      expect(await preTurn(managed, 'Plan it\n\n[gis activated]', { hidden: true }, { activationResend: true })).toBeNull()
      expect(pick).not.toHaveBeenCalled()
    })
  })

  it('reuses the hint and keeps the trace on an auth retry', async () => {
    const managed = session('auth-retry')
    managed.turnRoutingHint = HINT
    const kept = { trace: trace(), assigned: new Set<string>() }
    managed.teamRoutingTrace = kept
    expect(await preTurn(managed, 'Plan a wetland bird survey', undefined, { authRetry: true }))
      .toEqual({ thinkingOverride: null, suggestionHint: null, routingHint: HINT })
    expect(managed.teamRoutingTrace).toBe(kept)
    expect(pick).not.toHaveBeenCalled()
  })

  it('fails open when the check throws or rejects', async () => {
    pick.mockImplementation(() => { throw new Error('sync boom') })
    expect(await preTurn(session('sync-throw'), 'Plan a wetland bird survey')).toEqual({ thinkingOverride: null, suggestionHint: null, routingHint: null })
    pick.mockImplementation(async () => { throw new Error('async boom') })
    const managed = session('async-throw')
    expect(await preTurn(managed, 'Plan a wetland bird survey')).toEqual({ thinkingOverride: null, suggestionHint: null, routingHint: null })
    expect(managed.turnRoutingHint).toBeNull()
  })

  it('records the previous request\'s follow-up when a new request starts', async () => {
    const followUps: string[][] = []
    spyOn(teamRouting, 'teamRoutingFollowUp').mockImplementation((_trace, assigned) => { followUps.push([...assigned]) })
    const managed = session('next-request')
    managed.teamRoutingTrace = { trace: trace(), assigned: new Set(['field-research']) }
    pick.mockImplementation(async () => ({ hint: null, trace: null }))
    await preTurn(managed, 'thanks')
    expect(followUps).toEqual([['field-research']])
    expect(managed.teamRoutingTrace).toBeUndefined()
  })

  it('marks the trace when assign_team starts the team, and records the follow-up when the request ends', async () => {
    const followUps: string[][] = []
    spyOn(teamRouting, 'teamRoutingFollowUp').mockImplementation((_trace, assigned) => { followUps.push([...assigned]) })
    const managed = session('assign')
    managed.teamRoutingTrace = { trace: trace(), assigned: new Set() }
    let fail = true
    ;(sm as any).startDelegation = async () => {
      if (fail) throw new Error('could not create')
      return { sessionId: 'c1', teamName: 'Field Research', profileName: 'Principal Investigator' }
    }
    const fns = (sm as any).buildTeamsFns(managed)
    await expect(fns.assignTeam({ team: 'field-research', task: 'Survey' })).rejects.toThrow('could not create')
    expect([...managed.teamRoutingTrace!.assigned]).toEqual([])
    fail = false
    await fns.assignTeam({ team: 'field-research', task: 'Survey' })
    expect([...managed.teamRoutingTrace!.assigned]).toEqual(['field-research'])

    await saveSession({ id: managed.id, workspaceRootPath: tmpRoot, createdAt: 1, lastUsedAt: 1, messages: [], tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 } } as any)
    await (sm as any).onProcessingStopped(managed.id, 'complete')
    expect(followUps).toEqual([['field-research']])
    expect(managed.teamRoutingTrace).toBeUndefined()
  })

  describe('sendMessage', () => {
    async function chiefWithAgent(id: string) {
      const managed = session(id)
      await saveSession({ id, workspaceRootPath: tmpRoot, createdAt: 1, lastUsedAt: 1, messages: [], tokenUsage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, contextTokens: 0, costUsd: 0 } } as any)
      const calls: Array<{ message: string; options?: { turnContext?: string } }> = []
      ;(sm as any).getOrCreateAgent = async () => ({
        getModel: () => 'claude-sonnet-4-6',
        setAllSources: () => {},
        getSessionId: () => 'sdk-session',
        chat: async function* (message: string, _attachments?: unknown, options?: { turnContext?: string }) {
          calls.push({ message, options })
          yield { type: 'complete' }
        },
      })
      return { managed, calls }
    }

    it('adds the routing hint to the turn context of a chief session, not to the message', async () => {
      const { managed, calls } = await chiefWithAgent('chief-send')
      await sm.sendMessage(managed.id, 'Plan a wetland bird survey for May')
      expect(calls[0]!.message).toBe('Plan a wetland bird survey for May')
      expect(calls[0]!.options?.turnContext).toBe(HINT)
      expect(managed.messages.find(m => m.role === 'user')?.content).toBe('Plan a wetland bird survey for May')
    })

    it('adds it after the suggestion hint', async () => {
      const { managed, calls } = await chiefWithAgent('chief-both')
      ;(sm as any).startPreTurnDecisions = async () => ({ thinkingOverride: null, suggestionHint: '<system-reminder>s</system-reminder>', routingHint: HINT })
      await sm.sendMessage(managed.id, 'Plan a wetland bird survey')
      expect(calls[0]!.options?.turnContext).toBe(`<system-reminder>s</system-reminder>\n\n${HINT}`)
    })

    it('starts the turn unchanged when the check fails', async () => {
      pick.mockImplementation(async () => { throw new Error('boom') })
      const { managed, calls } = await chiefWithAgent('chief-fail')
      await sm.sendMessage(managed.id, 'Plan a wetland bird survey')
      expect(calls).toHaveLength(1)
      expect(calls[0]!.options?.turnContext).toBeUndefined()
    })

    it('tolerates a pre-turn stub without routingHint', async () => {
      const { managed, calls } = await chiefWithAgent('chief-stub')
      ;(sm as any).startPreTurnDecisions = async () => ({ thinkingOverride: null, suggestionHint: null })
      await sm.sendMessage(managed.id, 'Plan a wetland bird survey')
      expect(calls[0]!.options?.turnContext).toBeUndefined()
    })
  })
})
