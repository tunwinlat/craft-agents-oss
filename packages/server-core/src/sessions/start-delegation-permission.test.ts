import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setPermissionMode, shouldPromptInAskMode, type PermissionMode } from '@craft-agent/shared/agent'
import type { AgentTeam } from '@craft-agent/shared/teams/types'
import { SessionManager, createManagedSession } from './SessionManager.ts'

/**
 * #12: `SessionManager.startDelegation` (reached through the real `buildTeamsFns`, as the
 * assign_team / delegate_to_member / handover_to_team tools do) must never start a delegated
 * session looser than its caller unless the exact canonical mode went through the Ask-mode
 * approval gate. These drive the real method, not the `resolveDelegationPermissionMode` helper.
 */

const TEAMS: AgentTeam[] = [{
  slug: 'field-research', name: 'Field Research', description: 'Ecological field surveys', lead: 'pi', charter: '', path: '/ws/teams/field-research',
  profiles: [
    { id: 'pi', name: 'Principal Investigator', role: 'Study design', sources: [], skills: [], instructions: '', path: '/p/pi.md' },
    { id: 'ecologist', name: 'Field Ecologist', role: 'Surveys', sources: [], skills: [], instructions: '', path: '/p/eco.md' },
  ],
}, {
  // A handover goes to another team: a team that hands over to itself is a loop (#22)
  slug: 'lab', name: 'Lab Analysis', description: 'Sample analysis', lead: 'chemist', charter: '', path: '/ws/teams/lab',
  profiles: [{ id: 'chemist', name: 'Lab Chemist', role: 'Analysis', sources: [], skills: [], instructions: '', path: '/p/chem.md' }],
}]

type Tool = 'assign_team' | 'delegate_to_member' | 'handover_to_team'
const TOOLS: Tool[] = ['assign_team', 'delegate_to_member', 'handover_to_team']

// Spellings parsePermissionMode accepts but the tool schema (and the exact-key bypass) does not.
const LOOSER_SPELLINGS: Array<[string, PermissionMode]> = [
  ['execute', 'allow-all'], ['Allow-All', 'allow-all'], [' allow-all', 'allow-all'], ['EXECUTE ', 'allow-all'],
  ['GUARDED', 'guarded'], [' Guarded\t', 'guarded'],
]

describe('startDelegation permission mode (#12)', () => {
  let tmpRoot: string
  let sm: SessionManager
  let created: Array<{ permissionMode?: PermissionMode }>
  let seq = 0

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'sm-start-delegation-'))
    sm = new SessionManager()
    created = []
    ;(sm as any).loadTeamsSafe = () => TEAMS
    ;(sm as any).persistSession = () => {}
    ;(sm as any).flushSession = async () => {}
    ;(sm as any).existingSourceSlugs = () => []
    ;(sm as any).sendMessage = async () => {}
    ;(sm as any).createSession = async (_workspaceId: string, options: { permissionMode?: PermissionMode }) => {
      created.push(options)
      const id = `child-${++seq}`
      ;(sm as any).sessions.set(id, createManagedSession({ id, name: id }, workspace() as never, { messagesLoaded: true }))
      return { id }
    }
    sm.setEventSink(() => {})
  })

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true })
  })

  const workspace = () => ({ id: 'ws-test', name: 'Test Workspace', rootPath: tmpRoot, createdAt: Date.now() })

  /** A caller session in `mode`, set up so every team tool is usable from it. */
  function caller(mode: PermissionMode) {
    const id = `caller-${++seq}`
    const managed = createManagedSession({ id, name: id }, workspace() as never, { messagesLoaded: true })
    managed.team = { teamSlug: 'field-research', profileId: 'pi' }
    ;(sm as any).sessions.set(id, managed)
    setPermissionMode(id, mode)
    return managed
  }

  /** What the tool handler in the agent runs: the TeamsCapability built for the session. */
  function run(managed: ReturnType<typeof caller>, tool: Tool, permissionMode: string | undefined) {
    const fns = (sm as any).buildTeamsFns(managed)
    const base = { task: 'survey the wetland', title: undefined, permissionMode }
    if (tool === 'assign_team') return fns.assignTeam({ ...base, team: 'field-research' }) as Promise<{ permissionMode: string; permissionNote?: string }>
    if (tool === 'delegate_to_member') return fns.delegateToMember({ ...base, member: 'ecologist' }) as Promise<{ permissionMode: string; permissionNote?: string }>
    return fns.handoverToTeam({ ...base, team: 'lab', summary: 's' }) as Promise<{ permissionMode: string; permissionNote?: string }>
  }

  for (const tool of TOOLS) {
    describe(tool, () => {
      it('an Ask caller gets the looser mode only for the exact canonical keys the gate approved', async () => {
        for (const mode of ['guarded', 'allow-all'] as const) {
          const result = await run(caller('ask'), tool, mode)
          expect(result.permissionMode).toBe(mode)
          expect(created.at(-1)!.permissionMode).toBe(mode)
        }
      })

      it('an Ask caller asking with an alias, other casing or whitespace is clamped to Ask', async () => {
        for (const [raw] of LOOSER_SPELLINGS) {
          const result = await run(caller('ask'), tool, raw)
          expect(result.permissionMode).toBe('ask')
          expect(created.at(-1)!.permissionMode).toBe('ask')
          expect(result.permissionNote).toContain('lowered')
        }
      })

      it('a non-Ask caller never starts a looser session, whatever the spelling', async () => {
        for (const callerMode of ['safe', 'guarded'] as const) {
          const order = ['safe', 'ask', 'guarded', 'allow-all']
          for (const raw of ['allow-all', 'execute', 'Allow-All', ' allow-all', 'GUARDED', 'guarded']) {
            const result = await run(caller(callerMode), tool, raw)
            expect(order.indexOf(result.permissionMode)).toBeLessThanOrEqual(order.indexOf(callerMode))
            expect(created.at(-1)!.permissionMode).toBe(result.permissionMode as PermissionMode)
          }
        }
      })

      it('no request, an unknown value or a non-string keeps the caller mode', async () => {
        for (const raw of [undefined, 'bogus', '', 42 as unknown as string]) {
          expect((await run(caller('ask'), tool, raw)).permissionMode).toBe('ask')
          expect((await run(caller('guarded'), tool, raw)).permissionMode).toBe('guarded')
        }
      })
    })
  }

  it('the gate and startDelegation agree: whatever the Ask-mode gate lets through without a prompt never starts looser than Ask', async () => {
    const remembered = { isCommandWhitelisted: () => false } as never
    const context = { workspaceRootPath: tmpRoot } as never
    const spellings = [...LOOSER_SPELLINGS.map(([raw]) => raw), 'guarded', 'allow-all', 'safe', 'explore', 'ASK', 'bogus', '']
    for (const tool of TOOLS) {
      for (const raw of spellings) {
        const prompted = shouldPromptInAskMode(`mcp__session__${tool}`, { team: 'field-research', member: 'ecologist', task: 't', permissionMode: raw }, remembered, context) !== null
        const result = await run(caller('ask'), tool, raw)
        if (!prompted) expect(['safe', 'ask']).toContain(result.permissionMode)
      }
    }
  })

  // handover_to_team reports to the chief (the parent) but the mode ceiling is the *invoking*
  // member's, which is the session the Ask gate ran for: a Safe member under an Ask chief can't
  // start the next team in Execute.
  it('handover_to_team ceilings on the invoking member, not on the chief it reports to', async () => {
    const chief = caller('ask')
    const member = caller('safe')
    // Another team's member: a delegated session can't hand over to its own team (#22)
    member.team = { teamSlug: 'other-team', profileId: 'x' }
    member.delegation = { kind: 'team', title: 't', task: 't', status: 'running', startedAt: 1, updatedAt: 1 }
    member.parentSessionId = chief.id
    expect((await run(member, 'handover_to_team', 'allow-all')).permissionMode).toBe('safe')
    expect((await run(member, 'handover_to_team', 'execute')).permissionMode).toBe('safe')
  })
})
