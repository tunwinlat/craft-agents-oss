import { describe, expect, test } from 'bun:test';
import { CodexSubagentActivity } from './subagent-activity.ts';

const root = 'native-root';
const child = 'native-child';
const turn = 'craft-parent-turn';
const toolUseId = `codex:subagent:${root}:${child}`;

function collab(overrides: Record<string, unknown> = {}) {
  return {
    threadId: root,
    item: {
      type: 'collabAgentToolCall', id: 'tool-call', tool: 'spawnAgent',
      status: 'completed', senderThreadId: root, receiverThreadIds: [child],
      agentsStates: {}, model: 'gpt-6.2-sol', ...overrides,
    },
  };
}

function activity(kind: string, agentThreadId: string, threadId = root) {
  return { threadId, item: { type: 'subAgentActivity', kind, agentThreadId, model: null } };
}

describe('Codex native subagent activity', () => {
  test('renders the child on the parent turn; spawn completion is not worker completion', () => {
    const adapter = new CodexSubagentActivity(root);
    expect(adapter.onNotification('item/started', collab({ status: 'inProgress', receiverThreadIds: [] }), turn)).toEqual([]);
    expect(adapter.onNotification('item/completed', collab({ agentsStates: { [child]: { status: 'running' } } }), turn)).toEqual([
      expect.objectContaining({ type: 'tool_start', toolName: 'codex_subagent', toolUseId, turnId: turn }),
    ]);
    const waited = collab({ tool: 'wait', agentsStates: { [child]: { status: 'completed', message: 'Found the fixture' } } });
    expect(adapter.onNotification('item/completed', waited, 'later-turn')).toEqual([
      expect.objectContaining({ type: 'tool_result', toolUseId, turnId: turn, result: 'Completed: Found the fixture', isError: false }),
    ]);
  });

  test('deduplicates subAgentActivity and collaboration events for the same child', () => {
    const adapter = new CodexSubagentActivity(root);
    expect(adapter.onNotification('item/completed', activity('started', child), turn)).toHaveLength(1);
    expect(adapter.onNotification('item/completed', collab(), turn)).toEqual([]);
    expect(adapter.onNotification('item/completed', activity('completed', child), turn)).toHaveLength(1);
    expect(adapter.onNotification('item/completed', activity('completed', child), turn)).toEqual([]);
    expect(adapter.onNotification('item/completed', collab(), turn)).toEqual([]);
  });

  test('ignores unrelated threads and does not project child text into the main reply', () => {
    const adapter = new CodexSubagentActivity(root);
    expect(adapter.onNotification('item/started', activity('started', 'unknown', 'different-root'), turn)).toEqual([]);
    expect(adapter.onNotification('item/completed', collab({ senderThreadId: 'different-root' }), turn)).toEqual([]);
    expect(adapter.onNotification('item/completed', collab(), turn)).toHaveLength(1);
    expect(adapter.onNotification('item/agentMessage/delta', { threadId: child, delta: 'not a root answer' }, turn)).toEqual([]);
  });

  test('nests descendant activity and marks unfinished children interrupted on teardown', () => {
    const adapter = new CodexSubagentActivity(root);
    adapter.onNotification('item/started', activity('started', child), turn);
    const nested = adapter.onNotification('item/started', activity('started', 'grandchild', child), turn);
    expect(nested).toEqual([expect.objectContaining({ type: 'tool_start', parentToolUseId: toolUseId })]);
    expect(adapter.interruptAll()).toEqual([
      expect.objectContaining({ toolUseId, result: 'Interrupted', isError: true }),
      expect.objectContaining({ parentToolUseId: toolUseId, result: 'Interrupted', isError: true }),
    ]);
    expect(adapter.interruptAll()).toEqual([]);
  });
});
