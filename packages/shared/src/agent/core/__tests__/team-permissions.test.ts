import { describe, expect, it } from 'bun:test';
import { shouldPromptInAskMode, type PermissionManagerLike } from '../pre-tool-use.ts';
import { resolveDelegationPermissionMode } from '../../mode-types.ts';
import { parseSessionToolArgs, SESSION_TOOL_REGISTRY } from '@craft-agent/session-tools-core';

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

// #12: the gate and startDelegation must agree on every spelling parsePermissionMode accepts.
describe('permission mode spellings (#12)', () => {
  const tools = ['assign_team', 'delegate_to_member', 'handover_to_team'];
  const looser: Array<[string, 'allow-all' | 'guarded']> = [
    ['execute', 'allow-all'], ['Allow-All', 'allow-all'], [' allow-all', 'allow-all'], ['EXECUTE ', 'allow-all'],
    ['GUARDED', 'guarded'], [' Guarded\t', 'guarded'],
  ];

  it('the gate prompts for aliases, casing and whitespace, keyed on the internal mode', () => {
    for (const tool of tools) {
      for (const [raw, mode] of looser) {
        const prompt = shouldPromptInAskMode(`mcp__session__${tool}`, { team: 'x', member: 'm', task: 't', permissionMode: raw }, none, context);
        expect(prompt).toMatchObject({ promptType: 'api_mutation', remember: { kind: 'command', key: `teams:escalate:${mode}` } });
        expect(prompt?.description).toContain(mode === 'allow-all' ? 'Execute mode' : 'Guarded mode');
      }
    }
  });

  it('an "always allow" for the internal mode covers its spellings; stricter spellings never prompt', () => {
    const remembered = fake(key => key === 'teams:escalate:allow-all');
    expect(shouldPromptInAskMode('mcp__session__assign_team', { team: 'x', task: 't', permissionMode: 'execute' }, remembered, context)).toBeNull();
    expect(shouldPromptInAskMode('mcp__session__assign_team', { team: 'x', task: 't', permissionMode: 'GUARDED' }, remembered, context)).not.toBeNull();
    for (const raw of ['explore', 'ASK', ' safe ', 'ask-to-edit', 'bogus', '']) {
      expect(shouldPromptInAskMode('mcp__session__assign_team', { team: 'x', task: 't', permissionMode: raw }, none, context)).toBeNull();
    }
    expect(shouldPromptInAskMode('mcp__session__assign_team', { team: 'x', task: 't', permissionMode: 42 }, none, context)).toBeNull();
  });

  it('startDelegation takes the Ask-mode bypass only for exact internal mode keys', () => {
    expect(resolveDelegationPermissionMode('ask', 'allow-all')).toEqual({ mode: 'allow-all' });
    expect(resolveDelegationPermissionMode('ask', 'guarded')).toEqual({ mode: 'guarded' });
    expect(resolveDelegationPermissionMode('ask', 'safe')).toEqual({ mode: 'safe' });
    for (const [raw] of looser) {
      const result = resolveDelegationPermissionMode('ask', raw);
      expect(result.mode).toBe('ask');
      expect(result.note).toContain('lowered to ask');
    }
    // Stricter aliases are still honoured; unknown values fall back to the caller's mode.
    expect(resolveDelegationPermissionMode('ask', 'explore').mode).toBe('safe');
    expect(resolveDelegationPermissionMode('ask', 'bogus')).toMatchObject({ mode: 'ask' });
    expect(resolveDelegationPermissionMode('ask', 42)).toMatchObject({ mode: 'ask' });
    expect(resolveDelegationPermissionMode('ask', undefined)).toEqual({ mode: 'ask' });
  });

  it('startDelegation never exceeds a non-Ask caller, whatever the spelling', () => {
    for (const caller of ['safe', 'guarded'] as const) {
      for (const raw of ['allow-all', 'execute', 'Allow-All', ' allow-all', 'GUARDED', 'guarded']) {
        const { mode } = resolveDelegationPermissionMode(caller, raw);
        expect(['safe', 'ask', 'guarded'].indexOf(mode)).toBeLessThanOrEqual(['safe', 'ask', 'guarded'].indexOf(caller));
      }
    }
    expect(resolveDelegationPermissionMode('allow-all', 'execute')).toEqual({ mode: 'allow-all' });
    expect(resolveDelegationPermissionMode('guarded', 'ASK')).toEqual({ mode: 'ask' });
    expect(resolveDelegationPermissionMode('guarded', undefined)).toEqual({ mode: 'guarded' });
  });

  it('team tool schemas reject the aliases (Pi/Codex validate before calling the handler)', () => {
    for (const tool of tools) {
      const def = SESSION_TOOL_REGISTRY.get(tool)!;
      const base = { team: 'x', member: 'm', task: 't', summary: 's' };
      for (const [raw] of looser) {
        const result = parseSessionToolArgs(def, { ...base, permissionMode: raw });
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.error).toContain('permissionMode');
      }
      expect(parseSessionToolArgs(def, { ...base, permissionMode: 'allow-all' }).ok).toBe(true);
    }
  });
});
