import type { AgentEvent, AgentEventUsage } from '@craft-agent/core/types';
import { CodexSubagentActivity } from './subagent-activity.ts';

/**
 * Pure projection of Codex app-server notifications (one root turn) onto Craft AgentEvents.
 * Tool cards use Craft's canonical tool names (Bash, Edit, Write, WebSearch) so the existing
 * renderers, diff views and file-change tracking work unchanged.
 */

type Json = Record<string, unknown>;

/** Generic dispatcher for Craft tools that were not registered when the thread started. */
export const CRAFT_CALL_TOOL = 'craft_call_tool';

/** Codex reserves `mcp__*` for its own MCP tools: Craft's `mcp__x__y` is offered as `craft__x__y`. */
export function toCodexToolName(craftName: string): string {
  return craftName.startsWith('mcp__') ? `craft__${craftName.slice('mcp__'.length)}` : craftName;
}

export function fromCodexToolName(codexName: string): string {
  return codexName.startsWith('craft__') ? `mcp__${codexName.slice('craft__'.length)}` : codexName;
}

const MAX_OUTPUT_CHARS = 200_000;
const MAX_CHILD_TURNS = 128;

function object(value: unknown): Json | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function id(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256;
}

/** `/usr/bin/zsh -lc 'printf hi > x'` → `printf hi > x`. */
export function displayCommand(item: Json): string {
  const actions = Array.isArray(item.commandActions) ? item.commandActions : [];
  const single = actions.length === 1 ? str(object(actions[0])?.command) : undefined;
  if (single) return single;
  const raw = str(item.command) ?? '';
  const wrapped = raw.match(/^\S*\b(?:ba|z|da)?sh\s+-l?c\s+'([\s\S]*)'$/);
  return wrapped ? wrapped[1]!.replace(/'\\''/g, "'") : raw;
}

/** Split a unified diff into replacement blocks (old/new text per hunk). */
export function diffToEdits(diff: string): Array<{ oldText: string; newText: string }> {
  const edits: Array<{ oldText: string; newText: string }> = [];
  let current: { old: string[]; next: string[] } | undefined;
  const flush = () => {
    if (current && (current.old.length || current.next.length)) {
      edits.push({ oldText: current.old.join('\n'), newText: current.next.join('\n') });
    }
  };
  for (const line of diff.split('\n')) {
    if (line.startsWith('@@')) { flush(); current = { old: [], next: [] }; continue; }
    if (line.startsWith('--- ') || line.startsWith('+++ ') || line.startsWith('diff ') || line.startsWith('index ')) continue;
    if (line.startsWith('\\')) continue; // "\ No newline at end of file"
    if (!current) current = { old: [], next: [] };
    if (line.startsWith('-')) current.old.push(line.slice(1));
    else if (line.startsWith('+')) current.next.push(line.slice(1));
    else if (line.startsWith(' ')) { current.old.push(line.slice(1)); current.next.push(line.slice(1)); }
  }
  flush();
  return edits;
}

interface FileChangeCard {
  toolUseId: string;
  toolName: 'Edit' | 'Write';
  input: Record<string, unknown>;
  displayName: string;
}

export function fileChangeCards(item: Json): FileChangeCard[] {
  const changes = Array.isArray(item.changes) ? item.changes : [];
  return changes.flatMap((raw, index): FileChangeCard[] => {
    const change = object(raw);
    const path = str(change?.path);
    if (!change || !path) return [];
    const kind = str(object(change.kind)?.type) ?? str(change.kind) ?? 'update';
    const diff = str(change.diff) ?? '';
    const toolUseId = changes.length === 1 ? String(item.id) : `${String(item.id)}#${index}`;
    if (kind === 'add') {
      return [{ toolUseId, toolName: 'Write', displayName: 'Write File', input: { file_path: path, content: diff } }];
    }
    if (kind === 'delete') {
      return [{ toolUseId, toolName: 'Write', displayName: 'Delete File', input: { file_path: path, content: '', deleted: true } }];
    }
    const edits = diffToEdits(diff);
    const movePath = str(object(change.kind)?.move_path) ?? str(object(change.kind)?.movePath);
    return [{
      toolUseId, toolName: 'Edit', displayName: movePath ? 'Move File' : 'Edit File',
      input: {
        file_path: path,
        ...(movePath && { move_path: movePath }),
        edits,
        old_string: edits[0]?.oldText ?? '',
        new_string: edits[0]?.newText ?? '',
      },
    }];
  });
}

function dynamicToolTarget(item: Json): { toolName: string; input: Record<string, unknown> } {
  const tool = str(item.tool) ?? 'tool';
  const args = object(item.arguments) ?? {};
  if (tool === CRAFT_CALL_TOOL && typeof args.tool === 'string') {
    return { toolName: fromCodexToolName(args.tool), input: object(args.arguments) ?? {} };
  }
  const namespace = str(item.namespace);
  return { toolName: fromCodexToolName(namespace ? `${namespace}__${tool}` : tool), input: args };
}

function contentText(items: unknown): string {
  if (!Array.isArray(items)) return '';
  return items.map(entry => {
    const item = object(entry);
    if (item?.type === 'inputText' || item?.type === 'text') return str(item.text) ?? '';
    if (item?.type === 'inputImage') return '[image]';
    return '';
  }).filter(Boolean).join('\n');
}

function toolMetadata(input: Record<string, unknown>): { intent?: string; displayName?: string } {
  return { intent: str(input._intent), displayName: str(input._displayName) };
}

function withoutMetadata(input: Record<string, unknown>): Record<string, unknown> {
  const { _intent: _i, _displayName: _d, ...rest } = input;
  return rest;
}

export interface CodexTokenTotals {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
}

export function tokenTotals(value: unknown): CodexTokenTotals | undefined {
  const total = object(value);
  if (!total) return undefined;
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  return {
    inputTokens: num(total.inputTokens),
    outputTokens: num(total.outputTokens),
    cachedInputTokens: num(total.cachedInputTokens),
  };
}

export type CodexTurnOutcome =
  | { status: 'completed' }
  | { status: 'interrupted' }
  | { status: 'failed'; message: string };

/**
 * Stateful mapper for one root turn. Feed every notification; it ignores other threads/turns,
 * except sub-agent activity rooted in this turn.
 */
export class CodexTurnEventMapper {
  private readonly finalItems = new Set<string>();
  private readonly streamedItems = new Set<string>();
  private readonly commandOutput = new Map<string, string>();
  private readonly startedTools = new Set<string>();
  private readonly childTurns = new Map<string, string>();
  private readonly activity: CodexSubagentActivity;
  private startTotals?: CodexTokenTotals;
  private lastTotals?: CodexTokenTotals;
  private lastInput = 0;
  private contextWindow?: number;
  outcome?: CodexTurnOutcome;

  constructor(private readonly threadId: string, private turnId?: string) {
    this.activity = new CodexSubagentActivity(threadId);
  }

  setTurnId(turnId: string): void { this.turnId = turnId; }

  /** Craft messages carry the Codex turn ID: branching forks the thread at it. */
  private craftTurnId(): string { return this.turnId ?? ''; }

  /** Seed with the thread's totals before this turn so usage is reported per turn. */
  setStartTotals(totals: CodexTokenTotals | undefined): void { this.startTotals = totals; }

  get usage(): AgentEventUsage | undefined {
    if (!this.lastTotals) return undefined;
    const start = this.startTotals ?? { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
    return {
      inputTokens: this.lastInput,
      outputTokens: Math.max(0, this.lastTotals.outputTokens - start.outputTokens),
      cacheReadTokens: Math.max(0, this.lastTotals.cachedInputTokens - start.cachedInputTokens),
      contextWindow: this.contextWindow,
    };
  }

  get totals(): CodexTokenTotals | undefined { return this.lastTotals; }

  map(method: string, raw: unknown): AgentEvent[] {
    const params = object(raw);
    if (!params) return [];
    const threadId = params.threadId;
    const item = object(params.item);

    // Sub-agent activity (child threads spawned from this turn).
    if (threadId !== this.threadId) {
      if (!id(threadId) || !this.turnId) return [];
      const turn = object(params.turn);
      if (method === 'turn/started' && turn?.rootTurnId === this.turnId && id(turn.id) && this.childTurns.size < MAX_CHILD_TURNS) {
        this.childTurns.set(threadId, turn.id);
        return [];
      }
      if ((method === 'item/started' || method === 'item/completed') && item &&
          (item.type === 'subAgentActivity' || item.type === 'collabAgentToolCall') &&
          this.childTurns.get(threadId) === params.turnId) {
        return this.activity.onNotification(method, params, this.turnId) as AgentEvent[];
      }
      return [];
    }

    if (method === 'thread/tokenUsage/updated') {
      const usage = object(params.tokenUsage);
      const totals = tokenTotals(usage?.total);
      if (!totals) return [];
      this.lastTotals = totals;
      const last = tokenTotals(usage?.last);
      if (last) this.lastInput = last.inputTokens;
      if (typeof usage?.modelContextWindow === 'number') this.contextWindow = usage.modelContextWindow;
      return [{ type: 'usage_update', usage: { inputTokens: this.lastInput, contextWindow: this.contextWindow } }];
    }

    if (this.turnId && params.turnId !== undefined && params.turnId !== this.turnId) return [];

    switch (method) {
      case 'item/agentMessage/delta': {
        const itemId = str(params.itemId);
        const delta = str(params.delta);
        if (!itemId || !delta || !this.finalItems.has(itemId)) return [];
        this.streamedItems.add(itemId);
        return [{ type: 'text_delta', text: delta, turnId: this.craftTurnId() }];
      }
      case 'item/commandExecution/outputDelta': {
        const itemId = str(params.itemId);
        const delta = str(params.delta);
        if (itemId && delta) {
          const previous = this.commandOutput.get(itemId) ?? '';
          if (previous.length < MAX_OUTPUT_CHARS) this.commandOutput.set(itemId, previous + delta);
        }
        return [];
      }
      case 'item/started':
      case 'item/completed':
        if (!item) return [];
        if ((item.type === 'subAgentActivity' || item.type === 'collabAgentToolCall') && this.turnId) {
          return this.activity.onNotification(method, params, this.turnId) as AgentEvent[];
        }
        return method === 'item/started' ? this.itemStarted(item) : this.itemCompleted(item);
      case 'error': {
        const error = object(params.error);
        const message = str(error?.message) ?? 'Codex reported an error.';
        if (params.willRetry === true) return [{ type: 'retry', phase: 'backoff', message }];
        return [];
      }
      case 'turn/completed': {
        const turn = object(params.turn);
        const status = str(turn?.status);
        if (status === 'completed') this.outcome = { status: 'completed' };
        else if (status === 'interrupted') this.outcome = { status: 'interrupted' };
        else this.outcome = { status: 'failed', message: str(object(turn?.error)?.message) ?? 'Codex turn failed.' };
        return [...this.activity.interruptAll() as AgentEvent[]];
      }
      default:
        return [];
    }
  }

  private itemStarted(item: Json): AgentEvent[] {
    const itemId = str(item.id);
    if (!itemId) return [];
    switch (item.type) {
      case 'agentMessage':
        if (item.phase === 'final_answer' || item.phase === undefined || item.phase === null) this.finalItems.add(itemId);
        return [];
      case 'commandExecution': {
        this.startedTools.add(itemId);
        return [{
          type: 'tool_start', toolName: 'Bash', toolUseId: itemId, turnId: this.craftTurnId(),
          input: { command: displayCommand(item), ...(str(item.cwd) && { cwd: str(item.cwd) }) },
          displayName: 'Run Command',
        }];
      }
      case 'fileChange':
        return fileChangeCards(item).map(card => {
          this.startedTools.add(card.toolUseId);
          return {
            type: 'tool_start' as const, toolName: card.toolName, toolUseId: card.toolUseId,
            input: card.input, displayName: card.displayName, turnId: this.craftTurnId(),
          };
        });
      case 'dynamicToolCall':
      case 'mcpToolCall': {
        const target = item.type === 'dynamicToolCall'
          ? dynamicToolTarget(item)
          : { toolName: `mcp__${str(item.server) ?? 'codex'}__${str(item.tool) ?? 'tool'}`, input: object(item.arguments) ?? {} };
        this.startedTools.add(itemId);
        const meta = toolMetadata(target.input);
        return [{
          type: 'tool_start', toolName: target.toolName, toolUseId: itemId, turnId: this.craftTurnId(),
          input: withoutMetadata(target.input), ...meta,
        }];
      }
      case 'webSearch':
        this.startedTools.add(itemId);
        return [{
          type: 'tool_start', toolName: 'WebSearch', toolUseId: itemId, turnId: this.craftTurnId(),
          input: { query: str(item.query) ?? '' }, displayName: 'Web Search',
        }];
      case 'imageView':
        this.startedTools.add(itemId);
        return [{
          type: 'tool_start', toolName: 'Read', toolUseId: itemId, turnId: this.craftTurnId(),
          input: { file_path: str(item.path) ?? '' }, displayName: 'View Image',
        }];
      default:
        return [];
    }
  }

  private itemCompleted(item: Json): AgentEvent[] {
    const itemId = str(item.id);
    if (!itemId) return [];
    switch (item.type) {
      case 'agentMessage': {
        const text = str(item.text) ?? '';
        if (!text) return [];
        if (this.finalItems.has(itemId)) return [{ type: 'text_complete', text, turnId: this.craftTurnId() }];
        return [{ type: 'text_complete', text, isIntermediate: true, turnId: this.craftTurnId() }];
      }
      case 'reasoning': {
        const summary = (Array.isArray(item.summary) ? item.summary : []).filter((s): s is string => typeof s === 'string' && !!s.trim());
        return summary.length ? [{ type: 'text_complete', text: summary.join('\n\n'), isIntermediate: true, turnId: this.craftTurnId() }] : [];
      }
      case 'plan': {
        const text = str(item.text);
        return text ? [{ type: 'text_complete', text, isIntermediate: true, turnId: this.craftTurnId() }] : [];
      }
      case 'contextCompaction':
        return [{ type: 'info', message: 'Codex compacted the conversation context.', compactionTrigger: 'auto' }];
      case 'commandExecution': {
        const output = (str(item.aggregatedOutput) ?? this.commandOutput.get(itemId) ?? '').slice(0, MAX_OUTPUT_CHARS);
        this.commandOutput.delete(itemId);
        const exitCode = typeof item.exitCode === 'number' ? item.exitCode : undefined;
        const status = str(item.status);
        const declined = status === 'declined';
        const isError = declined || status === 'failed' || (exitCode !== undefined && exitCode !== 0);
        const result = declined ? 'Command was declined.'
          : output || (exitCode !== undefined ? `(exit code ${exitCode})` : '(no output)');
        return this.toolResult(itemId, 'Bash', isError && exitCode !== undefined && !declined ? `${result}\n\nExit code: ${exitCode}` : result, isError, item);
      }
      case 'fileChange': {
        const status = str(item.status);
        const isError = status === 'failed' || status === 'declined';
        const result = status === 'declined' ? 'Change was declined.' : status === 'failed' ? 'Change failed to apply.' : 'Change applied.';
        return fileChangeCards(item).flatMap(card => this.toolResult(card.toolUseId, card.toolName, result, isError, item));
      }
      case 'dynamicToolCall': {
        const target = dynamicToolTarget(item);
        const text = contentText(item.contentItems) || (item.success === false ? 'Tool call failed.' : '(no output)');
        return this.toolResult(itemId, target.toolName, text, item.success === false, item);
      }
      case 'mcpToolCall': {
        const result = object(item.result);
        const error = object(item.error);
        const text = error ? (str(error.message) ?? 'MCP tool failed.') : (contentText(result?.content) || JSON.stringify(result ?? {}));
        return this.toolResult(itemId, `mcp__${str(item.server) ?? 'codex'}__${str(item.tool) ?? 'tool'}`, text, !!error, item);
      }
      case 'webSearch':
        return this.toolResult(itemId, 'WebSearch', `Searched: ${str(item.query) ?? ''}`, false, item);
      case 'imageView':
        return this.toolResult(itemId, 'Read', 'Viewed image.', false, item);
      default:
        return [];
    }
  }

  private toolResult(toolUseId: string, toolName: string, result: string, isError: boolean, _item: Json): AgentEvent[] {
    if (!this.startedTools.delete(toolUseId)) return [];
    return [{ type: 'tool_result', toolUseId, toolName, result, isError, turnId: this.craftTurnId() }];
  }

  /** Close any tool cards left open (interrupt/transport loss). */
  closeOpenTools(reason: string): AgentEvent[] {
    const events: AgentEvent[] = [...this.startedTools].map(toolUseId => ({
      type: 'tool_result' as const, toolUseId, result: reason, isError: true, turnId: this.craftTurnId(),
    }));
    this.startedTools.clear();
    return [...events, ...this.activity.interruptAll() as AgentEvent[]];
  }
}
