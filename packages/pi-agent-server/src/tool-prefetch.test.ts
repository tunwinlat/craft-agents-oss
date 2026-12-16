import { describe, expect, it } from 'bun:test';
import {
  ToolPrefetcher,
  approveToolInput,
  sameArguments,
  type PrefetchDecision,
  type PrefetchToolResult,
} from './tool-prefetch.ts';
import { stripCraftMetadata } from './craft-metadata-schema.ts';

// #121: the parallel call_llm prefetch runs the pre-tool-use approval BEFORE it sends a
// tool_execute_request. These tests drive the prefetcher the way index.ts does (message_end start,
// then the tool wrapper's approveToolInput, then the proxy tool's consumeResult) against a fake
// main process that answers pre_tool_use_request and tool_execute_request.

const CALL_LLM = 'mcp__session__call_llm';
const PROTECTED = '/path/to/config/credentials.enc';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

type Call = { id: string; name: string; arguments: Record<string, unknown> };
const call = (id: string, args: Record<string, unknown>): Call => ({ id, name: CALL_LLM, arguments: args });

/** A fake main process: records the protocol in order and lets a test answer each request. */
function harness(policy: (input: Record<string, unknown>, id: string) => Promise<PrefetchDecision> | PrefetchDecision) {
  const log: string[] = [];
  const decided: Array<{ id: string; input: Record<string, unknown> }> = [];
  const executed: Array<{ id: string; args: Record<string, unknown> }> = [];
  const execResults = new Map<string, ReturnType<typeof deferred<PrefetchToolResult>>>();
  const prefetcher = new ToolPrefetcher({
    decide: async (_name, input, id) => {
      log.push(`pre_tool_use_request:${id}`);
      decided.push({ id, input });
      return policy(input, id);
    },
    execute: (_name, id, args) => {
      log.push(`tool_execute_request:${id}`);
      executed.push({ id, args });
      const d = deferred<PrefetchToolResult>();
      execResults.set(id, d);
      return d.promise;
    },
    prepareArgs: (c) => ({ ...(c.arguments as Record<string, unknown>) }),
    strip: input => stripCraftMetadata(input),
  });
  const finish = (id: string, content = 'done') => execResults.get(id)!.resolve({ content, isError: false });
  return { prefetcher, log, decided, executed, finish };
}

const flush = () => new Promise(resolve => setTimeout(resolve, 5));
const ALLOW: PrefetchDecision = { action: 'allow' };

/** What the tool wrapper + proxy execute do when the SDK reaches the call. */
async function runLikeTheSdk(h: ReturnType<typeof harness>, c: Call, askNormally: () => Promise<Record<string, unknown>> = async () => { throw new Error('asked again'); }) {
  const approved = await approveToolInput(h.prefetcher, c.id, { ...c.arguments }, askNormally);
  const pending = h.prefetcher.consumeResult(c.id);
  return { approved, pending };
}

describe('ToolPrefetcher: approval before execution (#121)', () => {
  it('Explore: sends no tool_execute_request for the protected call, and the model gets the block reason', async () => {
    const reason = 'Reads protected credentials.enc. Explore mode does not run it.';
    const h = harness(input => (JSON.stringify(input).includes(PROTECTED) ? { action: 'block', reason } : ALLOW));
    const calls = [call('c1', { prompt: 'a' }), call('c2', { prompt: 'b', attachments: [PROTECTED] })];
    h.prefetcher.start(calls);
    await flush();

    expect(h.log).toContain('pre_tool_use_request:c2');
    expect(h.executed.map(e => e.id)).toEqual(['c1']);
    expect(h.log.indexOf('pre_tool_use_request:c1')).toBeLessThan(h.log.indexOf('tool_execute_request:c1'));

    // The SDK reaches the blocked call: the wrapper throws the block reason, nothing is re-asked.
    await expect(runLikeTheSdk(h, calls[1]!)).rejects.toThrow(reason);
    expect(h.executed.map(e => e.id)).toEqual(['c1']);
    // And nothing lingers for it.
    expect(h.prefetcher.has('c2')).toBe(false);
    expect(h.prefetcher.consumeResult('c2')).toBeUndefined();
  });

  it('Ask: nothing is sent for the protected call until the user approves', async () => {
    const answer = deferred<PrefetchDecision>();
    const h = harness(input => (JSON.stringify(input).includes(PROTECTED) ? answer.promise : ALLOW));
    const calls = [call('c1', { prompt: 'a' }), call('c2', { prompt: 'b', attachments: [PROTECTED] })];
    h.prefetcher.start(calls);
    await flush();
    expect(h.executed.map(e => e.id)).toEqual(['c1']);

    // The SDK gets to the pending call while the prompt is open: it waits on the same approval.
    let asked = 0;
    const waiting = runLikeTheSdk(h, calls[1]!, async () => { asked++; return {}; });
    await flush();
    expect(h.executed.map(e => e.id)).toEqual(['c1']);
    expect(h.decided.filter(d => d.id === 'c2')).toHaveLength(1);

    answer.resolve(ALLOW);
    const { approved, pending } = await waiting;
    expect(asked).toBe(0);
    expect(approved).toEqual({ prompt: 'b', attachments: [PROTECTED] });
    expect(h.executed.map(e => e.id)).toEqual(['c1', 'c2']);
    h.finish('c2', 'result-2');
    expect(await pending).toEqual({ content: 'result-2', isError: false });
  });

  it('Ask: on deny the request is never sent, now or later', async () => {
    const answer = deferred<PrefetchDecision>();
    const h = harness(input => (JSON.stringify(input).includes(PROTECTED) ? answer.promise : ALLOW));
    const calls = [call('c1', { prompt: 'a' }), call('c2', { prompt: 'b', attachments: [PROTECTED] })];
    h.prefetcher.start(calls);
    await flush();
    answer.resolve({ action: 'block', reason: 'Permission denied by user.' });
    await flush();
    expect(h.executed.map(e => e.id)).toEqual(['c1']);
    await expect(runLikeTheSdk(h, calls[1]!)).rejects.toThrow('Permission denied by user.');
    await flush();
    expect(h.executed.map(e => e.id)).toEqual(['c1']);
    expect(h.prefetcher.size).toBe(1); // only c1, awaiting its consumer
  });

  it('modify: the request carries the modified input (metadata stripped), not the model\'s', async () => {
    const h = harness(input => (input.prompt === 'a'
      ? { action: 'modify', input: { prompt: 'rewritten', _intent: 'kept for the UI' } }
      : ALLOW));
    const calls = [call('c1', { prompt: 'a', _intent: 'x' }), call('c2', { prompt: 'b' })];
    h.prefetcher.start(calls);
    await flush();
    expect(h.executed.find(e => e.id === 'c1')!.args).toEqual({ prompt: 'rewritten' });
    expect(h.executed.find(e => e.id === 'c2')!.args).toEqual({ prompt: 'b' });
    // The wrapper hands the proxy tool the same modified input.
    const approved = await approveToolInput(h.prefetcher, 'c1', { prompt: 'a', _intent: 'x' }, async () => { throw new Error('asked again'); });
    expect(approved).toEqual({ prompt: 'rewritten', _intent: 'kept for the UI' });
  });

  it('the pre-tool-use request (PreToolUse automation, intent capture) precedes the execute request', async () => {
    const h = harness(() => ALLOW);
    h.prefetcher.start([call('c1', { prompt: 'a', _intent: 'Summarize' }), call('c2', { prompt: 'b' })]);
    await flush();
    // The approval is sent with the metadata the main process captures the intent from.
    expect(h.decided[0]!.input).toEqual({ prompt: 'a', _intent: 'Summarize' });
    for (const id of ['c1', 'c2']) {
      expect(h.log.indexOf(`pre_tool_use_request:${id}`)).toBeGreaterThanOrEqual(0);
      expect(h.log.indexOf(`pre_tool_use_request:${id}`)).toBeLessThan(h.log.indexOf(`tool_execute_request:${id}`));
    }
  });

  it('an unprotected batch still runs concurrently: both requests are in flight before either resolves', async () => {
    const h = harness(() => ALLOW);
    const calls = [call('c1', { prompt: 'a' }), call('c2', { prompt: 'b' }), call('c3', { prompt: 'c' })];
    h.prefetcher.start(calls);
    await flush();
    expect(h.executed.map(e => e.id)).toEqual(['c1', 'c2', 'c3']); // none finished yet

    // Consumed one after another, as the SDK does; results arrive out of order.
    const results: PrefetchToolResult[] = [];
    const runs = calls.map(async (c) => {
      const { pending } = await runLikeTheSdk(h, c);
      results.push(await pending!);
    });
    h.finish('c3', 'r3');
    h.finish('c1', 'r1');
    h.finish('c2', 'r2');
    await Promise.all(runs);
    expect(results.map(r => r.content).sort()).toEqual(['r1', 'r2', 'r3']);
    expect(h.prefetcher.size).toBe(0);
  });

  it('asks for approval once per call (concurrently) and never a second time when the SDK arrives', async () => {
    const gates = [deferred<PrefetchDecision>(), deferred<PrefetchDecision>()];
    let n = 0;
    const h = harness(() => gates[n++]!.promise);
    const calls = [call('c1', { prompt: 'a' }), call('c2', { prompt: 'b' })];
    h.prefetcher.start(calls);
    await flush();
    expect(h.decided.map(d => d.id)).toEqual(['c1', 'c2']); // both prompts queued at once
    gates[1]!.resolve(ALLOW);
    gates[0]!.resolve(ALLOW);
    for (const c of calls) await runLikeTheSdk(h, c);
    expect(h.decided).toHaveLength(2);
  });

  it('a call whose arguments the SDK changed is not trusted to the prefetch: it is approved again', async () => {
    const h = harness(() => ALLOW);
    const calls = [call('c1', { prompt: 'a' }), call('c2', { prompt: 'b' })];
    h.prefetcher.start(calls);
    await flush();
    let asked = 0;
    const approved = await approveToolInput(h.prefetcher, 'c1', { prompt: 'a', extra: true }, async () => { asked++; return { prompt: 'a', extra: true }; });
    expect(asked).toBe(1);
    expect(approved).toEqual({ prompt: 'a', extra: true });
    expect(h.prefetcher.consumeResult('c1')).toBeUndefined(); // the proxy tool takes the normal path
  });

  it('a call without a usable prefetch (invalid arguments, single call) is left to the normal path', async () => {
    const decide = async () => ALLOW;
    const execute = async () => { throw new Error('must not execute'); };
    const prefetcher = new ToolPrefetcher({ decide, execute, prepareArgs: () => null, strip: i => i });
    prefetcher.start([call('c1', {})]);
    expect(prefetcher.size).toBe(0);
    let asked = 0;
    await approveToolInput(prefetcher, 'c1', {}, async () => { asked++; return {}; });
    expect(asked).toBe(1);
  });

  it('a failed decision request blocks the call instead of running it', async () => {
    const executed: string[] = [];
    const prefetcher = new ToolPrefetcher({
      decide: async () => { throw new Error('transport down'); },
      execute: async (_n, id) => { executed.push(id); return { content: '', isError: false }; },
      prepareArgs: c => ({ ...(c.arguments as Record<string, unknown>) }),
      strip: i => i,
    });
    prefetcher.start([call('c1', { prompt: 'a' })]);
    await flush();
    expect(executed).toEqual([]);
    await expect(approveToolInput(prefetcher, 'c1', { prompt: 'a' }, async () => ({}))).rejects.toThrow('transport down');
  });

  it('clear() drops pending entries; an approval that lands afterwards sends nothing', async () => {
    const answer = deferred<PrefetchDecision>();
    const h = harness(() => answer.promise);
    h.prefetcher.start([call('c1', { prompt: 'a' }), call('c2', { prompt: 'b' })]);
    await flush();
    h.prefetcher.clear();
    expect(h.prefetcher.size).toBe(0);
    answer.resolve(ALLOW);
    await flush();
    expect(h.executed).toEqual([]);
  });

  it('discard() drops one entry, e.g. a call the SDK never reached', async () => {
    const answer = deferred<PrefetchDecision>();
    const h = harness(() => answer.promise);
    h.prefetcher.start([call('c1', { prompt: 'a' })]);
    h.prefetcher.discard('c1');
    answer.resolve(ALLOW);
    await flush();
    expect(h.executed).toEqual([]);
  });

  it('does not start the same call twice', async () => {
    const h = harness(() => ALLOW);
    const c = call('c1', { prompt: 'a' });
    h.prefetcher.start([c, c]);
    h.prefetcher.start([c]);
    await flush();
    expect(h.decided).toHaveLength(1);
  });

  it('compares arguments independent of key order', () => {
    expect(sameArguments({ a: 1, b: { c: [1, 2], d: 3 } }, { b: { d: 3, c: [1, 2] }, a: 1 })).toBe(true);
    expect(sameArguments({ a: 1 }, { a: 2 })).toBe(false);
    expect(sameArguments({ a: [1, 2] }, { a: [2, 1] })).toBe(false);
  });
});
