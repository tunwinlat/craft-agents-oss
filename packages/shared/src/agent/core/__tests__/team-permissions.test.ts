import { describe, expect, it } from 'bun:test';
import { shouldPromptInAskMode, type PermissionManagerLike } from '../pre-tool-use.ts';

// Agent Teams: starting a team in a looser mode than Ask needs the user's approval (Ask mode);
// the same or a stricter mode starts without a prompt.
const context = { workspaceRootPath: '/tmp/ws' };
const fake = (allowed: (key: string) => boolean): PermissionManagerLike => ({
  isCommandWhitelisted: allowed,
  getBaseCommand: (command: string) => command.split(' ')[0] ?? command,
  isDomainWhitelisted: () => false,
});
const none = fake(() => false);

describe('team tools in Ask mode', () => {
  it('prompts only when a looser permission mode is requested', () => {
    for (const tool of ['assign_team', 'delegate_to_member', 'handover_to_team']) {
      const name = `mcp__session__${tool}`;
      expect(shouldPromptInAskMode(name, { team: 'security', task: 'audit' }, none, context)).toBeNull();
      expect(shouldPromptInAskMode(name, { team: 'security', task: 'audit', permissionMode: 'ask' }, none, context)).toBeNull();
      expect(shouldPromptInAskMode(name, { team: 'security', task: 'audit', permissionMode: 'safe' }, none, context)).toBeNull();
      const prompt = shouldPromptInAskMode(name, { team: 'security', task: 'audit the repo', permissionMode: 'allow-all' }, none, context);
      expect(prompt).toMatchObject({ promptType: 'api_mutation', remember: { kind: 'command', key: 'teams:escalate:allow-all' } });
      expect(prompt?.description).toContain('Execute mode');
    }
    expect(shouldPromptInAskMode('mcp__session__delegate_to_member', { member: 'pentester', task: 'scan', permissionMode: 'guarded' }, none, context)?.description)
      .toBe('Start pentester in Guarded mode: scan');
  });

  it('remembers an "always allow" per mode', () => {
    const remembered = fake(key => key === 'teams:escalate:allow-all');
    expect(shouldPromptInAskMode('mcp__session__assign_team', { team: 'x', task: 't', permissionMode: 'allow-all' }, remembered, context)).toBeNull();
    expect(shouldPromptInAskMode('mcp__session__assign_team', { team: 'x', task: 't', permissionMode: 'guarded' }, remembered, context)).not.toBeNull();
  });
});
