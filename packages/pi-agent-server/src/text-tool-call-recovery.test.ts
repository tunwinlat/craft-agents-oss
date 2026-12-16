import { beforeEach, describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Agent, agentLoop, type AgentTool } from '@earendil-works/pi-agent-core';
import { createAssistantMessageEventStream, type AssistantMessage, type Model } from '@earendil-works/pi-ai';
import {
  MAX_RECOVERED_CALLS,
  coerceArgument,
  createTextToolCallRecoverer,
  getTextToolCallRecoveryStats,
  recoverTextToolCallsFromMessage,
  resetTextToolCallRecoveryStats,
  type RecoverableTool,
} from './text-tool-call-recovery.ts';
import { allowCraftMetadataProperties, stripCraftMetadata } from './craft-metadata-schema.ts';

// ── Fixtures (sanitized copies of the shapes in muskeg-hub#56) ──────────────────────────────────

const F = '｜'; // fullwidth pipe used by DeepSeek DSML
const open = (kind: string, attrs = '') => `<${F}DSML${F} ${kind}${attrs ? ' ' + attrs : ''}>`;
const close = (kind: string) => `</${F}DSML${F} ${kind}>`;

const FIXTURE_A = `
${open('invoke', 'name="_displayName" string="true"')}Publish evidence to lead${close('parameter')}
${open('parameter', 'name="_intent" string="true"')}Copy findings and artifacts into the evidence directory${close('parameter')}
${open('parameter', 'name="command" string="true"')}SRC={{SESSION_PATH}}/data/evidence; cp -r "$SRC" /tmp/out${close('parameter')}
${close('invoke')}
${close('calls')}`;

const FIXTURE_B = `${open('invoke', 'name="_bash_DISPLAY" string="true"')}bash${close('parameter')}
${open('parameter', 'name="_displayName" string="true"')}Verify Clock Check${close('parameter')}
${open('parameter', 'name="command" string="true"')}date -u${close('parameter')}
${close('invoke')}`;

// C: correct tool name, invoke never closed, last parameter never closed either.
const FIXTURE_C = `${open('invoke', 'name="_bash" string="true"')} bash
${open('parameter', 'name="_displayName" string="true"')}UPnP serial lookup${close('parameter')}
${open('parameter', 'name="command" string="true"')}curl -s http://192.0.2.1/desc.xml | grep serial`;

const bashTool: RecoverableTool = {
  name: 'bash',
  parameters: {
    type: 'object',
    properties: {
      command: { type: 'string' },
      timeout: { type: 'number' },
      _displayName: { type: 'string' },
      _intent: { type: 'string' },
    },
    required: ['command'],
  },
};
const writeTool: RecoverableTool = {
  name: 'write',
  parameters: {
    type: 'object',
    properties: { path: { type: 'string' }, content: { type: 'string' }, flag: { type: 'boolean' } },
    required: ['path', 'content'],
  },
};
const TOOLS = [bashTool, writeTool];

function msg(content: AssistantMessage['content'], stopReason: AssistantMessage['stopReason'] = 'stop'): AssistantMessage {
  return {
    role: 'assistant', content, api: 'openai-completions', provider: 'x', model: 'm', timestamp: 0, stopReason,
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  };
}
const textMsg = (text: string, stop: AssistantMessage['stopReason'] = 'stop') =>
  msg([{ type: 'thinking', thinking: '' }, { type: 'text', text }], stop);

function recover(text: string, tools: RecoverableTool[] = TOOLS, stop: AssistantMessage['stopReason'] = 'stop') {
  return recoverTextToolCallsFromMessage(textMsg(text, stop), tools);
}

beforeEach(() => resetTextToolCallRecoveryStats());

// ── Positive: fixtures A, B, C ──────────────────────────────────────────────────────────────────

describe('recovers the observed DSML shapes', () => {
  it('A: display name as invoke name, tool inferred from the arguments', () => {
    const { calls } = recover(FIXTURE_A);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.name).toBe('bash');
    expect(calls[0]!.arguments).toEqual({
      _displayName: 'Publish evidence to lead',
      _intent: 'Copy findings and artifacts into the evidence directory',
      command: 'SRC={{SESSION_PATH}}/data/evidence; cp -r "$SRC" /tmp/out',
    });
  });

  it('A: no recovery when two tools could take the arguments (ambiguous)', () => {
    const other: RecoverableTool = { name: 'other', parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } };
    const out = recover(FIXTURE_A, [bashTool, other]);
    expect(out.calls).toHaveLength(0);
    expect(out.rejectedReason).toContain('registered tool set');
  });

  it('B: _DISPLAY suffix on the name, tool name as invoke body', () => {
    const { calls } = recover(FIXTURE_B);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.name).toBe('bash');
    expect(calls[0]!.arguments).toEqual({ _displayName: 'Verify Clock Check', command: 'date -u' });
  });

  it('C: invoke and final parameter never closed', () => {
    const { calls } = recover(FIXTURE_C);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.name).toBe('bash');
    expect(calls[0]!.arguments).toEqual({
      _displayName: 'UPnP serial lookup',
      command: 'curl -s http://192.0.2.1/desc.xml | grep serial',
    });
  });

  it('accepts ASCII pipes, no space after the delimiter, and the function_calls wrapper', () => {
    const text = `Running it now.\n<|DSML|function_calls>\n<|DSML|invoke name="bash">\n<|DSML|parameter name="command" string="true">ls -la</|DSML|parameter>\n</|DSML|invoke>\n</|DSML|function_calls>\n`;
    const { calls } = recover(text);
    expect(calls.map(c => [c.name, c.arguments])).toEqual([['bash', { command: 'ls -la' }]]);
  });

  it('recovers several invokes in one block, in order', () => {
    const text = `${open('invoke', 'name="bash"')}${open('parameter', 'name="command"')}a${close('parameter')}${close('invoke')}\n` +
      `${open('invoke', 'name="write"')}${open('parameter', 'name="path"')}/tmp/x${close('parameter')}${open('parameter', 'name="content"')}hi${close('parameter')}${close('invoke')}`;
    const { calls } = recover(text);
    expect(calls.map(c => c.name)).toEqual(['bash', 'write']);
    expect(new Set(calls.map(c => c.id)).size).toBe(2);
  });

  it('allows prose on earlier lines, keeps the text in place (hook only returns the calls)', () => {
    const { calls } = recover(`I will publish the evidence now.\n\n${FIXTURE_B}`);
    expect(calls).toHaveLength(1);
  });
});

// ── Argument edge cases ─────────────────────────────────────────────────────────────────────────

describe('arguments', () => {
  const one = (value: string, key = 'command', tool = 'bash') =>
    recover(`${open('invoke', `name="${tool}"`)}${open('parameter', `name="${key}" string="true"`)}${value}${close('parameter')}${close('invoke')}`);

  it('keeps a value that contains a close-tag-like string followed by text', () => {
    const value = `echo '${close('parameter')} not the end' > /tmp/f`;
    expect(one(value).calls[0]!.arguments).toEqual({ command: value });
  });

  it('keeps newlines inside a value verbatim', () => {
    const value = 'set -e\ncat <<EOF\nline1\n\nline3\nEOF';
    expect(one(value).calls[0]!.arguments).toEqual({ command: value });
  });

  it('leaves "MX: 0" and numeric-looking shell strings as strings for string params', () => {
    expect(one('MX: 0').calls[0]!.arguments).toEqual({ command: 'MX: 0' });
    expect(one('0').calls[0]!.arguments).toEqual({ command: '0' });
    expect(one('true').calls[0]!.arguments).toEqual({ command: 'true' });
  });

  it('coerces only keys the schema declares non-string', () => {
    const r = recover(
      `${open('invoke', 'name="bash"')}${open('parameter', 'name="command"')}sleep 1${close('parameter')}` +
      `${open('parameter', 'name="timeout"')} 30 ${close('parameter')}${close('invoke')}`,
    );
    expect(r.calls[0]!.arguments).toEqual({ command: 'sleep 1', timeout: 30 });
    const w = recover(
      `${open('invoke', 'name="write"')}${open('parameter', 'name="path"')}true${close('parameter')}` +
      `${open('parameter', 'name="content"')}42${close('parameter')}${open('parameter', 'name="flag"')}false${close('parameter')}${close('invoke')}`,
    );
    expect(w.calls[0]!.arguments).toEqual({ path: 'true', content: '42', flag: false });
  });

  it('never coerces when the schema also allows a string, or the text does not parse', () => {
    expect(coerceArgument('12', { anyOf: [{ type: 'string' }, { type: 'number' }] })).toBe('12');
    expect(coerceArgument('12abc', { type: 'number' })).toBe('12abc');
    expect(coerceArgument('[1,2]', { type: 'array' })).toEqual([1, 2]);
    expect(coerceArgument('{"a":1}', { type: 'array' })).toBe('{"a":1}');
    expect(coerceArgument('x', undefined)).toBe('x');
  });

  it('preserves {{SESSION_PATH}} literally', () => {
    expect(one('ls {{SESSION_PATH}}/data').calls[0]!.arguments).toEqual({ command: 'ls {{SESSION_PATH}}/data' });
  });
});

// ── Negative cases ──────────────────────────────────────────────────────────────────────────────

describe('does not recover', () => {
  it('plain prose', () => {
    expect(recover('All done. Findings are in the evidence directory.').calls).toEqual([]);
  });

  it('an unknown tool (and rejects the whole batch)', () => {
    const text = `${open('invoke', 'name="launch_missiles"')}${open('parameter', 'name="command"')}x${close('parameter')}${close('invoke')}`;
    const out = recover(text);
    expect(out.calls).toEqual([]);
    expect(out.rejectedReason).toBeDefined();
    const mixed = `${open('invoke', 'name="bash"')}${open('parameter', 'name="command"')}ls${close('parameter')}${close('invoke')}\n` + text;
    expect(recover(mixed).calls).toEqual([]);
  });

  it.each(['length', 'error', 'aborted', 'toolUse'] as const)('stopReason %s with a marker', stop => {
    expect(recover(FIXTURE_B, TOOLS, stop).calls).toEqual([]);
  });

  it('when native tool calls are present (no duplicate execution)', () => {
    const m = msg([
      { type: 'toolCall', id: 'n1', name: 'bash', arguments: { command: 'ls' } },
      { type: 'text', text: FIXTURE_B },
    ]);
    expect(recoverTextToolCallsFromMessage(m, TOOLS).calls).toEqual([]);
  });

  it('a DSML block quoted inside a code fence', () => {
    expect(recover('The model printed:\n```\n' + FIXTURE_B + '\n```\n').calls).toEqual([]);
    expect(recover('Example:\n```text\n' + FIXTURE_B).calls).toEqual([]); // unterminated fence is still a fence
  });

  it('a block quoted in inline code or mid-sentence', () => {
    const inline = `${open('invoke', 'name="bash"')}${open('parameter', 'name="command"')}ls${close('parameter')}${close('invoke')}`;
    expect(recover('It emitted `' + inline + '` which is wrong.').calls).toEqual([]);
    expect(recover('It emitted ' + inline).calls).toEqual([]);
  });

  it('a block followed by more prose', () => {
    expect(recover(FIXTURE_B + '\n\nThat is the call I would make.').calls).toEqual([]);
    expect(recover(FIXTURE_B.replace(close('invoke'), '') + ' Thanks!').calls).toEqual([]);
  });

  it('malformed regions: unknown DSML tag, nameless parameter, duplicate key', () => {
    expect(recover(`${open('invoke', 'name="bash"')}${open('bogus')}x`).calls).toEqual([]);
    expect(recover(`${open('invoke', 'name="bash"')}${open('parameter')}x${close('parameter')}`).calls).toEqual([]);
    const dup = `${open('invoke', 'name="bash"')}${open('parameter', 'name="command"')}a${close('parameter')}${open('parameter', 'name="command"')}b${close('parameter')}`;
    expect(recover(dup).calls).toEqual([]);
  });

  it('ambiguous unclosed value that contains a close tag followed by prose', () => {
    const text = `${open('invoke', 'name="bash"')}${open('parameter', 'name="command"')}ls ${close('parameter')} and then more words`;
    expect(recover(text).calls).toEqual([]);
  });

  it('more than 20 calls: drops the batch', () => {
    const one = `${open('invoke', 'name="bash"')}${open('parameter', 'name="command"')}ls${close('parameter')}${close('invoke')}\n`;
    expect(recover(one.repeat(MAX_RECOVERED_CALLS)).calls).toHaveLength(MAX_RECOVERED_CALLS);
    const over = recover(one.repeat(MAX_RECOVERED_CALLS + 1));
    expect(over.calls).toEqual([]);
    expect(over.rejectedReason).toContain('cap');
  });

  it('only reads the last text block of the final message', () => {
    const m = msg([{ type: 'text', text: FIXTURE_B }, { type: 'text', text: 'Done.' }]);
    expect(recoverTextToolCallsFromMessage(m, TOOLS).calls).toEqual([]);
  });
});

describe('logging and counters', () => {
  it('logs a countable line without arguments and counts recoveries and rejections', () => {
    const lines: string[] = [];
    const hook = createTextToolCallRecoverer(l => lines.push(l));
    const ctx = { messages: [], tools: TOOLS as never };
    expect(hook(textMsg(FIXTURE_B), ctx as never)).toHaveLength(1);
    expect(hook(textMsg('prose'), ctx as never)).toHaveLength(0);
    expect(hook(textMsg(`${open('invoke', 'name="nope"')}x${close('invoke')}`), ctx as never)).toHaveLength(0);
    expect(getTextToolCallRecoveryStats()).toEqual({ messagesRecovered: 1, callsRecovered: 1, rejected: 1 });
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('recovered=1');
    expect(lines.join('\n')).not.toContain('date -u');
  });
});

// ── Loop-level: the patched pi-agent-core runLoop ───────────────────────────────────────────────

const model: Model<'openai-completions'> = {
  id: 'fake', name: 'Fake', api: 'openai-completions', provider: 'fake', baseUrl: 'https://invalid.test',
  reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8000, maxTokens: 1000,
};

/** A bash-like tool that behaves like pi-agent-server's wrapper: metadata allowed in the schema, stripped before execute. */
function makeBash(seen: Record<string, unknown>[]): AgentTool<any> {
  return {
    name: 'bash', label: 'bash', description: 'run', parameters: allowCraftMetadataProperties(bashTool.parameters) as never,
    execute: async (_id, params) => {
      seen.push(stripCraftMetadata(params as Record<string, unknown>));
      return { content: [{ type: 'text', text: 'ran ok' }], details: {} };
    },
  } as AgentTool<any>;
}

function scriptedStream(replies: AssistantMessage[]) {
  const contexts: unknown[] = [];
  const fn = (_model: unknown, context: { messages: { role: string }[] }) => {
    contexts.push(context.messages.map(m => m.role));
    const reply = replies[contexts.length - 1];
    if (!reply) throw new Error('unexpected extra model request');
    const stream = createAssistantMessageEventStream();
    stream.push({ type: 'start', partial: { ...reply, content: [] } });
    stream.push({ type: 'done', reason: reply.stopReason as 'stop' | 'toolUse' | 'length', message: reply });
    return stream;
  };
  return { fn, contexts };
}

async function drive(replies: AssistantMessage[], opts: { recover: boolean }) {
  const seen: Record<string, unknown>[] = [];
  const hookLog: string[] = [];
  const { fn, contexts } = scriptedStream(replies);
  const events: { type: string; message?: { role: string; content?: unknown; stopReason?: string } }[] = [];
  const stream = agentLoop(
    [{ role: 'user', content: 'go', timestamp: 0 }],
    { messages: [], tools: [makeBash(seen)] as never },
    {
      model, convertToLlm: msgs => msgs.filter(m => ['user', 'assistant', 'toolResult'].includes(m.role)) as never,
      recoverTextToolCalls: opts.recover ? createTextToolCallRecoverer(l => hookLog.push(l)) : undefined,
    } as never,
    undefined,
    fn as never,
  );
  for await (const e of stream) events.push(e as never);
  return { seen, hookLog, contexts, events, messages: await stream.result() };
}

/** Loop output without the synthetic tool-declaration `system` message. */
const roles = (ms: { role: string }[]) => ms.map(m => m.role).filter(r => r !== 'system');

const doneMsg = textMsg('Finished, summary follows.');

describe('patched runLoop', () => {
  it('a DSML-terminated turn runs the tool, persists the calls on the message, and the loop continues', async () => {
    const { seen, contexts, events, messages, hookLog } = await drive([textMsg(FIXTURE_A), doneMsg], { recover: true });
    expect(seen).toEqual([{ command: 'SRC={{SESSION_PATH}}/data/evidence; cp -r "$SRC" /tmp/out' }]); // metadata stripped
    expect(contexts).toHaveLength(2); // a second model request happened: the loop did not stop on the raw text
    expect(contexts[1]).toEqual(['user', 'assistant', 'toolResult']);
    expect(roles(messages)).toEqual(['user', 'assistant', 'toolResult', 'assistant']);
    const first = messages.find(m => m.role === 'assistant') as AssistantMessage;
    expect(first.stopReason).toBe('toolUse');
    expect(first.content.map(c => c.type)).toEqual(['thinking', 'text', 'toolCall']); // original text kept
    const call = first.content.find(c => c.type === 'toolCall')!;
    expect(call.type === 'toolCall' && call.arguments._displayName).toBe('Publish evidence to lead'); // args keep metadata
    // message_end seen by listeners/persistence already carries the recovered call
    const ends = events.filter(e => e.type === 'message_end' && e.message?.role === 'assistant');
    expect(JSON.stringify(ends[0]!.message!.content)).toContain('"toolCall"');
    expect(hookLog).toHaveLength(1);
    expect(events.filter(e => e.type === 'tool_execution_end')).toHaveLength(1);
  });

  it.each([['B', FIXTURE_B, 'date -u'], ['C', FIXTURE_C, 'curl -s http://192.0.2.1/desc.xml | grep serial']] as const)(
    'fixture %s executes once',
    async (_n, text, command) => {
      const { seen } = await drive([textMsg(text), doneMsg], { recover: true });
      expect(seen).toEqual([{ command }]);
    },
  );

  it('without the hook configured nothing changes (turn ends on the text)', async () => {
    const { seen, contexts, messages } = await drive([textMsg(FIXTURE_B)], { recover: false });
    expect(seen).toEqual([]);
    expect(contexts).toHaveLength(1);
    expect(roles(messages)).toEqual(['user', 'assistant']);
  });

  it('prose-only, unknown-tool and length stops are untouched', async () => {
    for (const reply of [textMsg('Done.'), textMsg(FIXTURE_B.replace('_bash_DISPLAY', 'zzz').replace('>bash<', '>zzz<')), textMsg(FIXTURE_B, 'length')]) {
      const { seen, messages } = await drive([reply], { recover: true });
      expect(seen).toEqual([]);
      expect(roles(messages)).toEqual(['user', 'assistant']);
      expect((messages.find(m => m.role === 'assistant') as AssistantMessage).content.some(c => c.type === 'toolCall')).toBe(false);
    }
  });

  it('native tool calls plus a marker in text execute once, via the native path', async () => {
    const native = msg([
      { type: 'text', text: FIXTURE_B },
      { type: 'toolCall', id: 'n1', name: 'bash', arguments: { command: 'echo native' } },
    ], 'toolUse');
    const { seen } = await drive([native, doneMsg], { recover: true });
    expect(seen).toEqual([{ command: 'echo native' }]);
  });

  it('a throwing recognizer leaves the message untouched', async () => {
    const seen: Record<string, unknown>[] = [];
    const { fn } = scriptedStream([textMsg(FIXTURE_B)]);
    const stream = agentLoop(
      [{ role: 'user', content: 'go', timestamp: 0 }],
      { messages: [], tools: [makeBash(seen)] as never },
      { model, convertToLlm: m => m as never, recoverTextToolCalls: () => { throw new Error('boom'); } } as never,
      undefined, fn as never,
    );
    const messages = await stream.result();
    expect(seen).toEqual([]);
    expect(roles(messages)).toEqual(['user', 'assistant']);
  });

  it('Agent forwards the hook property into the loop config', async () => {
    const seen: Record<string, unknown>[] = [];
    const { fn } = scriptedStream([textMsg(FIXTURE_B), doneMsg]);
    const agent = new Agent({
      initialState: { model, tools: [makeBash(seen)] as never },
      streamFn: fn as never,
      convertToLlm: m => m.filter(x => ['user', 'assistant', 'toolResult'].includes(x.role)) as never,
    });
    agent.recoverTextToolCalls = createTextToolCallRecoverer(() => {});
    await agent.prompt('go');
    expect(seen).toEqual([{ command: 'date -u' }]);
  });
});

// ── Fail loudly on dependency upgrade ───────────────────────────────────────────────────────────

describe('pi-agent-core patch guard', () => {
  const distDir = dirname(Bun.resolveSync('@earendil-works/pi-agent-core', import.meta.dir));
  const pkgDir = join(distDir, '..');

  it('is pinned to 1.9.0 and carries the recoverTextToolCalls hook', () => {
    const version = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')).version;
    expect(version).toBe('1.9.0'); // upgrading requires re-creating patches/@earendil-works%2Fpi-agent-core@<version>.patch
    const loop = readFileSync(join(distDir, 'agent-loop.js'), 'utf8');
    expect(loop).toContain('recoverTextToolCallsInMessage');
    expect(loop).toContain('config.recoverTextToolCalls');
    expect(readFileSync(join(distDir, 'agent.js'), 'utf8')).toContain('recoverTextToolCalls: this.recoverTextToolCalls');
    expect(readFileSync(join(distDir, 'types.d.ts'), 'utf8')).toContain('recoverTextToolCalls?: RecoverTextToolCalls');
  });

  it('the root package.json registers the patch for the same version', () => {
    const root = JSON.parse(readFileSync(join(import.meta.dir, '../../../package.json'), 'utf8'));
    expect(root.patchedDependencies['@earendil-works/pi-agent-core@1.9.0']).toBe('patches/@earendil-works%2Fpi-agent-core@1.9.0.patch');
    expect(JSON.parse(readFileSync(join(import.meta.dir, '../package.json'), 'utf8')).dependencies['@earendil-works/pi-agent-core']).toBe('1.9.0');
  });
});
