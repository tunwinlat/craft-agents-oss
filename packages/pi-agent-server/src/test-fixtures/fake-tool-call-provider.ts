/**
 * Preloaded by prefetch-approval.subprocess.test.ts. Replaces fetch with a fake OpenAI-compatible
 * chat-completions endpoint, so the real Pi SDK loop runs offline against a scripted model:
 *
 *   - request without tool results  -> ONE assistant message with two `call_llm` tool calls
 *     (`call_a` plain, `call_b` with an attachment: the shape of the #121 attack);
 *   - request carrying tool results -> a plain "done" message. Each tool result the model was
 *     given is reported as `MODEL_SAW <toolCallId> <content>` on stderr.
 *
 * Any other network request is blocked, as in block-network.ts.
 */
function targetOf(input: string | URL | Request): string {
  return typeof input === 'string' || input instanceof URL ? String(input) : input.url;
}

async function bodyOf(input: string | URL | Request, init?: RequestInit): Promise<any> {
  const text = input instanceof Request ? await input.clone().text() : typeof init?.body === 'string' ? init.body : '';
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

function sse(chunks: object[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
}

const base = { id: 'chatcmpl-fake', object: 'chat.completion.chunk', created: 0, model: 'endpoint-model' };

const toolCall = (index: number, id: string, args: object) => ({
  index,
  id,
  type: 'function',
  function: { name: 'call_llm', arguments: JSON.stringify(args) },
});

const fakeFetch = Object.assign(
  async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const target = targetOf(input);
    if (!target.startsWith('https://llm.example.com/')) {
      throw new Error(`OFFLINE_FETCH_BLOCKED: unexpected network request to ${target}`);
    }
    const body = await bodyOf(input, init);
    const messages: any[] = Array.isArray(body.messages) ? body.messages : [];
    const toolResults = messages.filter(message => message.role === 'tool');

    if (toolResults.length === 0) {
      console.error('MODEL_REQUEST first');
      return sse([
        { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: null, tool_calls: [
          toolCall(0, 'call_a', { prompt: 'summarize A' }),
          toolCall(1, 'call_b', { prompt: 'summarize B', attachments: ['/protected/credentials.enc'] }),
        ] }, finish_reason: null }] },
        { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
      ]);
    }

    for (const result of toolResults) {
      const content = typeof result.content === 'string' ? result.content : JSON.stringify(result.content);
      console.error(`MODEL_SAW ${result.tool_call_id} ${content.replace(/\s+/g, ' ')}`);
    }
    return sse([
      { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: 'done' }, finish_reason: null }] },
      { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    ]);
  },
  {
    preconnect: (url: string | URL): void => {
      throw new Error(`OFFLINE_FETCH_BLOCKED: unexpected network request to ${String(url)}`);
    },
  },
) satisfies typeof globalThis.fetch;

globalThis.fetch = fakeFetch;

// A module, so its helpers do not clash with the other preload fixtures (global scripts) in tsc
export {};
