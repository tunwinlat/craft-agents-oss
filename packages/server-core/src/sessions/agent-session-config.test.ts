import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { addProfile, saveTeam } from '@craft-agent/shared/teams'
import { preloadedTeamTools } from '@craft-agent/shared/agent'
import { buildAgentSessionConfig } from './SessionManager'

type Managed = Parameters<typeof buildAgentSessionConfig>[0]

function managed(extra: Record<string, unknown>, root: string): Managed {
  return { id: 's1', workspace: { rootPath: root }, lastMessageAt: 1, ...extra } as unknown as Managed
}

/**
 * The agent picks the team tools it loads up front from its session config. That config must carry
 * the team binding and the hidden/automation flags, or every session is treated as a chief session.
 */
describe('buildAgentSessionConfig → preloadedTeamTools', () => {
  it('passes the team binding, hidden and triggeredBy through to the agent', () => {
    const root = mkdtempSync(join(tmpdir(), 'agent-session-config-'))
    try {
      saveTeam(root, 'field-research', { name: 'Field Research', description: 'Interviews and surveys', lead: 'lead', charter: '# Field Research' })
      addProfile(root, 'field-research', { id: 'lead', name: 'Research Lead', role: 'Lead', instructions: 'Lead.' })
      addProfile(root, 'field-research', { id: 'interviewer', name: 'Interviewer', role: 'Interviews', instructions: 'Interview.' })

      const preload = (extra: Record<string, unknown>) => preloadedTeamTools(root, buildAgentSessionConfig(managed(extra, root)))
      expect(preload({})).toEqual(['assign_team', 'check_delegations'])
      expect(preload({ team: { teamSlug: 'field-research', profileId: 'lead' } })).toEqual(['delegate_to_member', 'check_delegations'])
      expect(preload({ team: { teamSlug: 'field-research', profileId: 'interviewer' } })).toEqual([])
      expect(preload({ hidden: true })).toEqual([])
      expect(preload({ triggeredBy: { automationId: 'a1' } })).toEqual([])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
