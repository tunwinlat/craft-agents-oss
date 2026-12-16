/**
 * Text tool-call recovery (muskeg-hub #56).
 *
 * Some models emit their native tool-call syntax as literal text (DeepSeek's DSML) and finish with
 * stopReason "stop" and zero native tool calls. Without help the turn ends on the raw markup and the
 * call never runs. The patched `@earendil-works/pi-agent-core` (patches/…pi-agent-core@1.9.0.patch)
 * calls `recoverTextToolCalls(message, context)` on such a finalized message; this module is the
 * policy behind that hook. The patch contains no parsing; everything is here so it is unit-testable.
 *
 * Provider-agnostic: an ordered list of recognizers, `dsml` only for now. Add another format by
 * appending to RECOGNIZERS; nothing else changes.
 *
 * ── Recovery rule (security-relevant) ─────────────────────────────────────────────────────────
 * Recovery happens only when ALL of these hold (the hook is only called for stop + no native calls):
 *  1. The text being examined is the LAST text block of the final message.
 *  2. The first DSML tag in it starts at the beginning of a line (only whitespace before it on that
 *     line) — a block quoted mid-sentence is prose, not a call.
 *  3. That tag is not inside a ``` / ~~~ fenced code block and not inside inline `code`.
 *  4. The DSML region runs to the END of the block: after the last DSML tag / parameter value only
 *     whitespace may follow. Anything after it means the model was talking, not calling.
 *  5. The whole region parses (no unknown DSML tags, parameters have a `name=`, no duplicate keys,
 *     no ambiguous value containing a close tag).
 *  6. Every invoke resolves to a tool in the session's REGISTERED tool set (unknown name → nothing
 *     is recovered, content untouched). Batch is all-or-nothing.
 *  7. At most MAX_RECOVERED_CALLS (20) invokes; more → whole batch dropped and logged.
 * Prose BEFORE the block on earlier lines is allowed (models often announce the call first).
 * Residual risk: an unfenced, line-starting, trailing DSML block quoted by the model as an example
 * and naming a real tool still executes; it runs through the normal validation + permission path.
 *
 * Arguments are strings unless the tool schema declares the key boolean/number/integer/array/object.
 */
import type { AgentContext, AgentToolCall } from '@earendil-works/pi-agent-core';
import type { AssistantMessage } from '@earendil-works/pi-ai';

export const MAX_RECOVERED_CALLS = 20;
const CRAFT_METADATA_KEYS = ['_displayName', '_intent'] as const;

// ── Types ───────────────────────────────────────────────────────────────────────────────────────

export interface RecoverableTool {
  name: string;
  parameters?: unknown;
}

export interface ParsedCall {
  /** Tool name candidates in priority order, from the markup; resolved against the registered tools. */
  nameCandidates: string[];
  /** Raw string arguments (before schema coercion). */
  args: Record<string, string>;
  /** True when the markup carried no usable tool name and the tool must be inferred from the args. */
  inferTool: boolean;
}

export type RecognizeResult =
  | { status: 'none' }
  | { status: 'rejected'; reason: string }
  | { status: 'ok'; calls: ParsedCall[] };

export interface Recognizer {
  id: string;
  recognize(text: string, tools: readonly RecoverableTool[]): RecognizeResult;
}

export interface RecoveryLogger {
  (message: string): void;
}

export interface RecoveryStats {
  /** Messages in which at least one call was recovered. */
  messagesRecovered: number;
  /** Total recovered calls. */
  callsRecovered: number;
  /** Messages where a marker was seen but nothing was recovered (rejected or unresolved). */
  rejected: number;
}

// ── DSML tokenizer / parser ─────────────────────────────────────────────────────────────────────

interface Tag {
  close: boolean;
  /** Lower-cased tag name: invoke | parameter | calls | function_calls | … */
  kind: string;
  attrs: string;
  start: number;
  end: number;
}

const FULLWIDTH_PIPE = /｜/g;
// <|DSML| invoke name="x">  </|DSML| parameter>  — `|` may be fullwidth or ASCII, optional space.
const TAG_RE = /<(\/?)\|DSML\|\s*([A-Za-z_][\w-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;
const KNOWN_KINDS = new Set(['invoke', 'parameter', 'calls', 'function_calls']);

function tokenize(normalized: string): Tag[] {
  const tags: Tag[] = [];
  TAG_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TAG_RE.exec(normalized)) !== null) {
    tags.push({
      close: m[1] === '/',
      kind: m[2]!.toLowerCase(),
      attrs: m[3] ?? '',
      start: m.index,
      end: m.index + m[0].length,
    });
  }
  return tags;
}

function attr(attrs: string, name: string): string | undefined {
  const m = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(attrs);
  return m ? (m[1] ?? m[2]) : undefined;
}

/** True when `index` is inside a fenced code block or an inline code span of `text`. */
function insideCode(text: string, index: number): boolean {
  const before = text.slice(0, index);
  // Fenced blocks: odd number of fence lines before the tag.
  const fences = before.match(/^[ \t]{0,3}(```|~~~)/gm);
  if (fences && fences.length % 2 === 1) return true;
  // Inline code: odd number of backticks earlier on the same line.
  const line = before.slice(before.lastIndexOf('\n') + 1);
  const ticks = line.match(/`/g);
  return !!ticks && ticks.length % 2 === 1;
}

const WS_ONLY = /^\s*$/;

/**
 * Where does the value that starts at `valueStart` (after tag index `ti`) end?
 * Structural tags (open parameter/invoke, close invoke/calls) always end it. A close-parameter tag
 * ends it only when what follows (after whitespace) is another DSML tag or the end of the text, so a
 * value that merely *contains* `</｜DSML｜ parameter>` followed by ordinary text stays intact.
 */
function findValueEnd(
  text: string,
  tags: Tag[],
  ti: number,
): { valueEnd: number; resume: number } | { error: string } {
  for (let j = ti; j < tags.length; j++) {
    const tag = tags[j]!;
    if (tag.kind === 'parameter' && tag.close) {
      const next = tags[j + 1];
      const gap = text.slice(tag.end, next ? next.start : text.length);
      if (WS_ONLY.test(gap)) return { valueEnd: tag.start, resume: j + 1 }; // close consumed
      continue; // close tag followed by prose: part of the value
    }
    // Any other DSML tag is structural and ends the value without being consumed here.
    return { valueEnd: tag.start, resume: j };
  }
  return { valueEnd: text.length, resume: tags.length };
}

function stripToolNameMarkup(name: string): string[] {
  const out: string[] = [];
  const add = (s: string) => { if (s && !out.includes(s)) out.push(s); };
  const trimmed = name.trim();
  add(trimmed);
  const noSuffix = trimmed.replace(/_display$/i, '');
  add(noSuffix);
  add(trimmed.replace(/^_+/, ''));
  add(noSuffix.replace(/^_+/, ''));
  return out;
}

function parseDsml(original: string): RecognizeResult {
  const normalized = original.replace(FULLWIDTH_PIPE, '|'); // 1:1 in UTF-16 units, so indices carry over
  const tags = tokenize(normalized);
  if (tags.length === 0) return { status: 'none' };

  const first = tags[0]!;
  if (insideCode(original, first.start)) return { status: 'none' };
  const lineStart = original.lastIndexOf('\n', first.start - 1) + 1;
  if (!WS_ONLY.test(original.slice(lineStart, first.start))) {
    return { status: 'none' }; // mid-line: quoted in prose
  }
  if (first.close || !['invoke', 'calls', 'function_calls'].includes(first.kind)) {
    return { status: 'rejected', reason: 'region does not start with an invoke/calls tag' };
  }
  for (const t of tags) {
    if (!KNOWN_KINDS.has(t.kind)) return { status: 'rejected', reason: `unknown DSML tag "${t.kind}"` };
  }

  const calls: ParsedCall[] = [];
  let current: ParsedCall | null = null;
  let lastEnd = first.start; // end offset of the last thing consumed
  let invokeAttrName = '';
  let invokeBody = '';

  const finalize = (): string | undefined => {
    if (!current) return undefined;
    const call: ParsedCall = current;
    const candidates: string[] = [];
    const bodyName = invokeBody.trim();
    const attrIsMetadata = (CRAFT_METADATA_KEYS as readonly string[]).includes(invokeAttrName);
    if (!attrIsMetadata) candidates.push(...stripToolNameMarkup(invokeAttrName));
    if (/^[\w.-]{1,100}$/.test(bodyName)) candidates.push(...stripToolNameMarkup(bodyName));
    call.nameCandidates = candidates.filter(Boolean);
    if (attrIsMetadata) {
      // Fixture A shape: the invoke tag carries a metadata key as its "name" and the body is its value.
      if (Object.prototype.hasOwnProperty.call(call.args, invokeAttrName)) return `duplicate argument "${invokeAttrName}"`;
      call.args[invokeAttrName] = invokeBody;
    }
    call.inferTool = attrIsMetadata;
    calls.push(call);
    current = null;
    return undefined;
  };

  let i = 0;
  while (i < tags.length) {
    const tag = tags[i]!;
    if (tag.kind === 'calls' || tag.kind === 'function_calls') {
      lastEnd = tag.end;
      i++;
      continue;
    }
    if (tag.kind === 'invoke' && !tag.close) {
      const err = finalize();
      if (err) return { status: 'rejected', reason: err };
      current = { nameCandidates: [], args: {}, inferTool: false };
      invokeAttrName = attr(tag.attrs, 'name') ?? '';
      const end = findValueEnd(original, tags, i + 1);
      if ('error' in end) return { status: 'rejected', reason: end.error };
      invokeBody = original.slice(tag.end, end.valueEnd);
      if (/<\|DSML\|/i.test(invokeBody.replace(FULLWIDTH_PIPE, '|'))) {
        return { status: 'rejected', reason: 'ambiguous invoke body' };
      }
      lastEnd = end.resume > i + 1 ? tags[end.resume - 1]!.end : end.valueEnd;
      i = end.resume;
      continue;
    }
    if (tag.kind === 'invoke' && tag.close) {
      const err = finalize();
      if (err) return { status: 'rejected', reason: err };
      lastEnd = tag.end;
      i++;
      continue;
    }
    if (tag.kind === 'parameter' && !tag.close) {
      if (!current) return { status: 'rejected', reason: 'parameter outside an invoke' };
      const key = attr(tag.attrs, 'name');
      if (!key) return { status: 'rejected', reason: 'parameter without a name attribute' };
      if (Object.prototype.hasOwnProperty.call(current.args, key)) {
        return { status: 'rejected', reason: `duplicate argument "${key}"` };
      }
      const end = findValueEnd(original, tags, i + 1);
      if ('error' in end) return { status: 'rejected', reason: end.error };
      let value = original.slice(tag.end, end.valueEnd);
      const atEof = end.resume >= tags.length && end.valueEnd === original.length;
      if (atEof) {
        // Unclosed final value: it must not swallow DSML markup, and trailing whitespace is stream padding.
        if (/<\/?\|DSML\|/i.test(value.replace(FULLWIDTH_PIPE, '|'))) {
          return { status: 'rejected', reason: 'ambiguous final parameter value' };
        }
        value = value.replace(/\s+$/, '');
      }
      current.args[key] = value;
      lastEnd = end.resume > i + 1 ? tags[end.resume - 1]!.end : end.valueEnd;
      i = end.resume;
      continue;
    }
    // Stray close-parameter between structures.
    lastEnd = tag.end;
    i++;
  }
  const err = finalize();
  if (err) return { status: 'rejected', reason: err };

  if (!WS_ONLY.test(original.slice(lastEnd))) {
    return { status: 'none' }; // prose after the block: the model kept talking
  }
  if (calls.length === 0) return { status: 'none' };
  return { status: 'ok', calls };
}

export const dsmlRecognizer: Recognizer = {
  id: 'dsml',
  recognize(text) {
    if (!/DSML/i.test(text)) return { status: 'none' };
    return parseDsml(text);
  },
};

export const RECOGNIZERS: readonly Recognizer[] = [dsmlRecognizer];

// ── Tool resolution and argument coercion ───────────────────────────────────────────────────────

function schemaProperties(tool: RecoverableTool): Record<string, any> {
  const p = (tool.parameters as { properties?: Record<string, any> } | undefined)?.properties;
  return p && typeof p === 'object' ? p : {};
}

function schemaRequired(tool: RecoverableTool): string[] {
  const r = (tool.parameters as { required?: unknown } | undefined)?.required;
  return Array.isArray(r) ? r.filter((x): x is string => typeof x === 'string') : [];
}

function resolveByName(candidates: string[], tools: readonly RecoverableTool[]): RecoverableTool | undefined {
  for (const c of candidates) {
    const exact = tools.find(t => t.name === c);
    if (exact) return exact;
  }
  for (const c of candidates) {
    const ci = tools.filter(t => t.name.toLowerCase() === c.toLowerCase());
    if (ci.length === 1) return ci[0];
  }
  return undefined;
}

/** The single registered tool whose schema accepts every non-metadata key and whose required keys are all present. */
function inferTool(args: Record<string, string>, tools: readonly RecoverableTool[]): RecoverableTool | undefined {
  const keys = Object.keys(args).filter(k => !(CRAFT_METADATA_KEYS as readonly string[]).includes(k));
  if (keys.length === 0) return undefined;
  const matches = tools.filter(t => {
    const props = schemaProperties(t);
    return keys.every(k => k in props) && schemaRequired(t).every(r => r in args);
  });
  return matches.length === 1 ? matches[0] : undefined;
}

function declaredTypes(propSchema: any): string[] {
  if (!propSchema || typeof propSchema !== 'object') return [];
  const types: string[] = [];
  const t = propSchema.type;
  if (typeof t === 'string') types.push(t);
  else if (Array.isArray(t)) types.push(...t.filter((x: unknown): x is string => typeof x === 'string'));
  for (const key of ['anyOf', 'oneOf'] as const) {
    if (Array.isArray(propSchema[key])) for (const sub of propSchema[key]) types.push(...declaredTypes(sub));
  }
  return types;
}

/** Coerce a raw string only when the schema declares a non-string type (and never when it also allows string). */
export function coerceArgument(raw: string, propSchema: unknown): unknown {
  const types = declaredTypes(propSchema);
  if (types.length === 0 || types.includes('string')) return raw;
  const v = raw.trim();
  if (types.includes('boolean') && (v === 'true' || v === 'false')) return v === 'true';
  if ((types.includes('number') || types.includes('integer')) && /^-?\d+(\.\d+)?$/.test(v)) {
    const n = Number(v);
    if (Number.isFinite(n) && (types.includes('number') || Number.isInteger(n))) return n;
  }
  if (types.includes('array') || types.includes('object')) {
    try {
      const parsed = JSON.parse(v);
      if (types.includes('array') && Array.isArray(parsed)) return parsed;
      if (types.includes('object') && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch { /* keep the string; schema validation will report it */ }
  }
  return raw;
}

// ── Orchestration ───────────────────────────────────────────────────────────────────────────────

let idSeq = 0;

function lastTextBlock(message: AssistantMessage): string | undefined {
  for (let i = message.content.length - 1; i >= 0; i--) {
    const block = message.content[i]!;
    if (block.type === 'text') return block.text;
    if (block.type !== 'thinking') return undefined;
  }
  return undefined;
}

export interface RecoveryOutcome {
  calls: AgentToolCall[];
  recognizer?: string;
  /** Set when a marker was seen but nothing was recovered. */
  rejectedReason?: string;
}

/**
 * Pure policy entry point. The caller (the patched loop hook) only invokes this for
 * stopReason "stop" with zero native tool calls; the checks are repeated so the module is safe alone.
 */
export function recoverTextToolCallsFromMessage(
  message: AssistantMessage,
  tools: readonly RecoverableTool[],
): RecoveryOutcome {
  if (message.stopReason !== 'stop') return { calls: [] };
  if (message.content.some(c => c.type === 'toolCall')) return { calls: [] };
  const text = lastTextBlock(message);
  if (!text) return { calls: [] };

  for (const recognizer of RECOGNIZERS) {
    const result = recognizer.recognize(text, tools);
    if (result.status === 'none') continue;
    if (result.status === 'rejected') return { calls: [], recognizer: recognizer.id, rejectedReason: result.reason };
    if (result.calls.length > MAX_RECOVERED_CALLS) {
      return {
        calls: [],
        recognizer: recognizer.id,
        rejectedReason: `${result.calls.length} calls exceeds the cap of ${MAX_RECOVERED_CALLS}; batch dropped`,
      };
    }
    const out: AgentToolCall[] = [];
    for (const parsed of result.calls) {
      const tool = resolveByName(parsed.nameCandidates, tools) ?? (parsed.inferTool ? inferTool(parsed.args, tools) : undefined);
      if (!tool) {
        return { calls: [], recognizer: recognizer.id, rejectedReason: 'tool name not in the registered tool set' };
      }
      const props = schemaProperties(tool);
      const args: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(parsed.args)) args[k] = coerceArgument(v, props[k]);
      out.push({
        type: 'toolCall',
        id: `recovered_${recognizer.id}_${(++idSeq).toString(36)}`,
        name: tool.name,
        arguments: args as AgentToolCall['arguments'],
      });
    }
    return { calls: out, recognizer: recognizer.id };
  }
  return { calls: [] };
}

const stats: RecoveryStats = { messagesRecovered: 0, callsRecovered: 0, rejected: 0 };

/** Process-wide counters (one pi-agent-server process per session). */
export function getTextToolCallRecoveryStats(): Readonly<RecoveryStats> {
  return { ...stats };
}

export function resetTextToolCallRecoveryStats(): void {
  stats.messagesRecovered = 0;
  stats.callsRecovered = 0;
  stats.rejected = 0;
}

/**
 * Build the `recoverTextToolCalls` hook for the Agent / loop config. Logs one line per recovery or
 * rejection (names and counts only, never arguments) and keeps the counters above.
 */
export function createTextToolCallRecoverer(log: RecoveryLogger) {
  return (message: AssistantMessage, context: AgentContext): AgentToolCall[] => {
    const tools = (context.tools ?? []) as readonly RecoverableTool[];
    const outcome = recoverTextToolCallsFromMessage(message, tools);
    if (outcome.calls.length > 0) {
      stats.messagesRecovered++;
      stats.callsRecovered += outcome.calls.length;
      log(
        `Text tool-call recovery: recognizer=${outcome.recognizer} recovered=${outcome.calls.length} ` +
        `tools=${outcome.calls.map(c => c.name).join(',')} totalMessages=${stats.messagesRecovered} totalCalls=${stats.callsRecovered}`,
      );
    } else if (outcome.rejectedReason) {
      stats.rejected++;
      log(`Text tool-call recovery: recognizer=${outcome.recognizer} not recovered (${outcome.rejectedReason}) totalRejected=${stats.rejected}`);
    }
    return outcome.calls;
  };
}

/** Wire the hook onto a Pi SDK session's agent (same way the SDK installs beforeToolCall). */
export function installTextToolCallRecovery(
  agent: { recoverTextToolCalls?: (message: AssistantMessage, context: AgentContext) => AgentToolCall[] },
  log: RecoveryLogger,
): void {
  agent.recoverTextToolCalls = createTextToolCallRecoverer(log);
}
