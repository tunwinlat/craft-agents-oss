import { describe, expect, it } from 'bun:test';
import { PiAgent } from '../pi-agent.ts';
import { NativeCodexAgent } from '../native-codex-agent.ts';
import type { BackendConfig } from '../backend/types.ts';
import { createMockBackendConfig, createMockSession, createMockWorkspace } from './test-utils.ts';

// #12: Pi and native Codex call session-registry handlers themselves, so they must enforce the
// tool's Zod schema first (provider-side JSON-schema enums are only advisory).

function withTeamsSpy(agent: object) {
  const started: Array<Record<string, unknown>> = [];
  const result = { sessionId: 's1', sessionName: 'S', teamName: 'T', profileName: 'P', role: 'r', permissionMode: 'ask' };
  const teams = {
    assignTeam: async (req: Record<string, unknown>) => { started.push(req); return result; },
    delegateToMember: async (req: Record<string, unknown>) => { started.push(req); return result; },
    handoverToTeam: async (req: Record<string, unknown>) => { started.push(req); return result; },
  };
  (agent as any).getSessionToolContext = () => ({ teams });
  return {
    started,
    run: (tool: string, args: Record<string, unknown>) =>
      (agent as any).executeSessionTool(tool, args) as Promise<{ content: string; isError: boolean }>,
  };
}

const backends: Array<[string, () => object]> = [
  ['PiAgent', () => new PiAgent({
    provider: 'pi',
    workspace: { id: 'ws-test', name: 'Test', rootPath: '/tmp/session-tool-arg-validation' },
    session: { id: 'sta-pi', workspaceRootPath: '/tmp/session-tool-arg-validation', createdAt: Date.now(), lastUsedAt: Date.now() },
    isHeadless: true,
    mcpPool: { getProxyToolDefs: () => [] },
  } as unknown as BackendConfig)],
  ['NativeCodexAgent', () => {
    const workspace = createMockWorkspace({ rootPath: '/tmp/session-tool-arg-validation' });
    return new NativeCodexAgent(createMockBackendConfig({
      provider: 'codex', model: 'codex/gpt-6.2-sol', workspace,
      session: createMockSession({ id: 'sta-codex', workspaceRootPath: workspace.rootPath }),
    }));
  }],
];

describe.each(backends)('%s session tool argument validation', (_name, make) => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ['assign_team', { team: 'x', task: 't' }],
    ['delegate_to_member', { member: 'm', task: 't' }],
    ['handover_to_team', { team: 'x', task: 't', summary: 's' }],
  ];

  it('rejects permission mode aliases before the handler runs', async () => {
    const agent = make();
    const { run, started } = withTeamsSpy(agent);
    try {
      for (const [tool, base] of cases) {
        for (const permissionMode of ['execute', 'Allow-All', ' allow-all', 'GUARDED']) {
          const result = await run(tool, { ...base, permissionMode });
          expect(result.isError).toBe(true);
          expect(result.content).toContain('permissionMode');
        }
      }
      expect(started).toEqual([]);
    } finally {
      (agent as any).destroy?.();
    }
  });

  it('rejects wrongly typed arguments and runs valid calls with the parsed arguments', async () => {
    const agent = make();
    const { run, started } = withTeamsSpy(agent);
    try {
      expect((await run('assign_team', { team: 42, task: 't' })).isError).toBe(true);
      expect((await run('assign_team', { task: 't' })).isError).toBe(true);
      expect(started).toEqual([]);
      const ok = await run('assign_team', { team: 'x', task: 't', permissionMode: 'allow-all', extra: 'dropped' });
      expect(ok.isError).toBe(false);
      expect(started).toEqual([{ team: 'x', task: 't', title: undefined, permissionMode: 'allow-all' }]);
    } finally {
      (agent as any).destroy?.();
    }
  });
});
