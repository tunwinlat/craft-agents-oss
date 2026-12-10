import type { AgentEvent } from '@craft-agent/core';

type ActivityEvent = Extract<AgentEvent, { type: 'tool_start' | 'tool_result' }>;
type JsonObject = Record<string, unknown>;

const TOOL_NAME = 'codex_subagent';
const MAX_TRACKED_AGENTS = 128;
const MAX_SUMMARY_LENGTH = 4_000;
const terminalStatus: Readonly<Record<string, { label: string; isError: boolean }>> = {
  completed: { label: 'Completed', isError: false },
  interrupted: { label: 'Interrupted', isError: true },
  errored: { label: 'Failed', isError: true },
  shutdown: { label: 'Closed', isError: true },
  notFound: { label: 'No longer available', isError: true },
};

function object(value: unknown): JsonObject | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : undefined;
}

interface ChildActivity {
  toolUseId: string;
  turnId: string;
  parentToolUseId?: string;
  finished: boolean;
}

/**
 * Projects Codex's own child threads onto Craft tool activity in a single session.
 * This never creates a Craft session, forwards child text as a root reply, or
 * dispatches a tool. One instance is scoped to one Codex root thread.
 */
export class CodexSubagentActivity {
  private readonly children = new Map<string, ChildActivity>();

  constructor(private readonly rootThreadId: string) {}

  onNotification(method: string, rawParams: unknown, rootTurnId: string): ActivityEvent[] {
    if (method !== 'item/started' && method !== 'item/completed') return [];
    const params = object(rawParams);
    const item = object(params?.item);
    const envelopeThreadId = params?.threadId;
    if (!item || typeof envelopeThreadId !== 'string' || !this.owns(envelopeThreadId)) return [];

    const events: ActivityEvent[] = [];
    if (item.type === 'subAgentActivity') {
      const childId = item.agentThreadId;
      if (typeof childId !== 'string' || childId === envelopeThreadId) return [];
      if (item.kind === 'started') {
        this.start(childId, envelopeThreadId, rootTurnId, events, item.model);
      } else if (method === 'item/completed') {
        if (item.kind === 'completed') this.finish(childId, 'completed', events);
        if (item.kind === 'interrupted') this.finish(childId, 'interrupted', events);
      }
    } else if (item.type === 'collabAgentToolCall') {
      const sender = item.senderThreadId;
      if (typeof sender !== 'string' || !this.owns(sender)) return [];
      if (sender !== envelopeThreadId && envelopeThreadId !== this.rootThreadId) return [];
      if (item.tool === 'spawnAgent' && Array.isArray(item.receiverThreadIds)) {
        for (const childId of item.receiverThreadIds) {
          if (typeof childId === 'string' && childId !== sender) {
            this.start(childId, sender, rootTurnId, events, item.model);
          }
        }
      }
      if (method === 'item/completed') {
        for (const [childId, rawState] of Object.entries(object(item.agentsStates) ?? {})) {
          const state = object(rawState);
          // The collab *tool* being done is not the same as a child being done.
          if (typeof state?.status === 'string') this.finish(childId, state.status, events, state.message);
        }
      }
    }
    return events;
  }

  /** Close unfinished activity if Craft tears down the parent run. */
  interruptAll(): ActivityEvent[] {
    const events: ActivityEvent[] = [];
    for (const childId of this.children.keys()) this.finish(childId, 'interrupted', events);
    return events;
  }

  private owns(threadId: string): boolean {
    return threadId === this.rootThreadId || this.children.has(threadId);
  }

  private start(
    childId: string, parentId: string, turnId: string, events: ActivityEvent[], model: unknown,
  ): void {
    if (!childId || childId === this.rootThreadId || this.children.has(childId)) return;
    if (this.children.size >= MAX_TRACKED_AGENTS) return;
    const activity: ChildActivity = {
      toolUseId: `codex:subagent:${this.rootThreadId}:${childId}`,
      turnId,
      parentToolUseId: this.children.get(parentId)?.toolUseId,
      finished: false,
    };
    this.children.set(childId, activity);
    events.push({
      type: 'tool_start',
      toolName: TOOL_NAME,
      toolUseId: activity.toolUseId,
      turnId: activity.turnId,
      parentToolUseId: activity.parentToolUseId,
      displayName: 'Codex subagent',
      intent: 'Delegated work in this session',
      input: typeof model === 'string' && model ? { model } : {},
    });
  }

  private finish(childId: string, state: string, events: ActivityEvent[], rawSummary?: unknown): void {
    const child = this.children.get(childId);
    if (!child || child.finished || !Object.hasOwn(terminalStatus, state)) return;
    const status = terminalStatus[state]!;
    child.finished = true;
    const summary = typeof rawSummary === 'string' ? rawSummary.trim().slice(0, MAX_SUMMARY_LENGTH) : '';
    events.push({
      type: 'tool_result',
      toolName: TOOL_NAME,
      toolUseId: child.toolUseId,
      turnId: child.turnId,
      parentToolUseId: child.parentToolUseId,
      isError: status.isError,
      result: summary ? `${status.label}: ${summary}` : status.label,
    });
  }
}
