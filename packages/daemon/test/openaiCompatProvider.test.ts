import { describe, expect, it } from 'vitest';
import { ModelProviderError, type ChatRequest } from '../src/native/modelProvider.js';
import { OpenAICompatProvider } from '../src/native/openaiCompatProvider.js';

function streamResponse(chunks: string[], status = 200): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
      controller.close();
    },
  });
  return new Response(body, { status });
}

const request = {
  model: 'test-model',
  messages: [{ role: 'user' as const, content: 'hello' }],
};

async function collect(
  provider: OpenAICompatProvider,
  req: ChatRequest = request,
) {
  const events = [];
  for await (const event of provider.stream(req)) events.push(event);
  return events;
}

describe('OpenAICompatProvider', () => {
  it('streams split text and reasoning deltas and assembles parallel tool calls', async () => {
    const chunks = [
      'data: {"choices":[{"delta":{"content":"Hel',
      'lo ","reasoning_content":"","reasoning":"Think"},"finish_reason":null}]}\n\n',
      'data: {"choices":[{"delta":{"reasoning":"ing", "tool_calls":[{"index":0,"id":"call-a","type":"function","function":{"name":"lookup","arguments":"{\\"q\\":"}},{"index":1,"id":"call-b","type":"function","function":{"name":"save","arguments":"{\\"v\\":"}}]},"finish_reason":null}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"x\\"}"}},{"index":1,"function":{"arguments":"1}"}}]},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":12,"completion_tokens":7}}\n\n',
      'data: [DONE]\n\n',
    ];
    const provider = new OpenAICompatProvider({
      baseUrl: 'http://localhost:11434/v1/',
      fetch: async () => streamResponse(chunks),
    });

    await expect(collect(provider)).resolves.toEqual([
      { type: 'text_delta', text: 'Hello ' },
      { type: 'thinking_delta', text: 'Think' },
      { type: 'thinking_delta', text: 'ing' },
      { type: 'tool_call', call: { id: 'call-a', name: 'lookup', arguments: { q: 'x' } } },
      { type: 'tool_call', call: { id: 'call-b', name: 'save', arguments: { v: 1 } } },
      { type: 'done', stopReason: 'tool_calls', usage: { inputTokens: 12, outputTokens: 7 } },
    ]);
  });

  it('ignores null fields in later tool-call deltas', async () => {
    const chunks = [
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{
        index: 0,
        id: 'call-1',
        function: { name: 'lookup', arguments: '{"value":' },
      }] }, finish_reason: null }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{
        index: 0,
        id: null,
        function: { name: null, arguments: '42}' },
      }] }, finish_reason: null }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{
        index: 0,
        function: { arguments: null },
      }] }, finish_reason: 'tool_calls' }] })}\n\n`,
    ];
    const provider = new OpenAICompatProvider({
      baseUrl: 'http://localhost:11434/v1',
      fetch: async () => streamResponse(chunks),
    });

    await expect(collect(provider)).resolves.toEqual([
      { type: 'tool_call', call: { id: 'call-1', name: 'lookup', arguments: { value: 42 } } },
      { type: 'done', stopReason: 'tool_calls' },
    ]);
  });

  it('cancels the response reader when the consumer stops early', async () => {
    let canceled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"first"}}]}\n\n'));
      },
      cancel() {
        canceled = true;
      },
    });
    const provider = new OpenAICompatProvider({
      baseUrl: 'http://localhost:11434/v1',
      fetch: async () => new Response(body),
    });

    for await (const event of provider.stream(request)) {
      expect(event).toEqual({ type: 'text_delta', text: 'first' });
      break;
    }
    expect(canceled).toBe(true);
  });

  it('cancels the response reader when [DONE] arrives before the stream ends', async () => {
    let canceled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
      },
      cancel() {
        canceled = true;
      },
    });
    const provider = new OpenAICompatProvider({
      baseUrl: 'http://localhost:11434/v1',
      fetch: async () => new Response(body),
    });

    await collect(provider);
    expect(canceled).toBe(true);
  });

  it('omits empty tools and tool calls and supports disabling usage reporting', async () => {
    let capturedInit: RequestInit | undefined;
    const provider = new OpenAICompatProvider({
      baseUrl: 'http://localhost:11434/v1',
      includeUsage: false,
      fetch: async (_url, init) => {
        capturedInit = init;
        return streamResponse(['data: [DONE]\n\n']);
      },
    });
    await collect(provider, {
      model: 'test-model',
      messages: [{ role: 'assistant', content: 'hello', toolCalls: [] }],
      tools: [],
    });

    const body = JSON.parse(String(capturedInit?.body));
    expect(body).not.toHaveProperty('tools');
    expect(body.messages[0]).toEqual({ role: 'assistant', content: 'hello' });
    expect(body).not.toHaveProperty('stream_options');
  });

  it('maps requests and sends bearer auth only when an API key is configured', async () => {
    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;
    const provider = new OpenAICompatProvider({
      id: 'custom',
      baseUrl: 'https://api.example.test/v1/',
      apiKey: 'secret-key',
      headers: { 'X-Custom': 'value' },
      fetch: async (url, init) => {
        capturedUrl = String(url);
        capturedInit = init;
        return streamResponse(['data: [DONE]\n\n']);
      },
    });
    const shapeRequest: ChatRequest = {
      model: 'test-model',
      messages: [
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            { id: 'call-1', name: 'lookup', arguments: { q: 'x' } },
            { id: 'call-2', name: 'noargs', arguments: undefined },
          ],
        },
        { role: 'tool', toolCallId: 'call-1', content: 'found' },
      ],
      tools: [{ name: 'lookup', description: 'Find a value', parameters: { type: 'object' } }],
      maxTokens: 90,
      temperature: 0.2,
    };
    await collect(provider, shapeRequest);
    expect(capturedUrl).toBe('https://api.example.test/v1/chat/completions');
    expect(new Headers(capturedInit?.headers).get('authorization')).toBe('Bearer secret-key');
    expect(new Headers(capturedInit?.headers).get('x-custom')).toBe('value');
    expect(JSON.parse(String(capturedInit?.body))).toEqual({
      model: 'test-model',
      messages: [
        { role: 'assistant', content: null, tool_calls: [
          { id: 'call-1', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' } },
          { id: 'call-2', type: 'function', function: { name: 'noargs', arguments: '{}' } },
        ] },
        { role: 'tool', tool_call_id: 'call-1', content: 'found' },
      ],
      stream: true,
      stream_options: { include_usage: true },
      tools: [{ type: 'function', function: { name: 'lookup', description: 'Find a value', parameters: { type: 'object' } } }],
      max_tokens: 90,
      temperature: 0.2,
    });

    const noKeyProvider = new OpenAICompatProvider({
      baseUrl: 'http://localhost:11434/v1',
      fetch: async (_url, init) => {
        expect(new Headers(init?.headers).has('authorization')).toBe(false);
        return streamResponse(['data: [DONE]\n\n']);
      },
    });
    await collect(noKeyProvider);
  });

  it('preserves an explicitly supplied authorization header without an API key', async () => {
    const provider = new OpenAICompatProvider({
      baseUrl: 'http://localhost:11434/v1',
      headers: { Authorization: 'Custom explicit credential' },
      fetch: async (_url, init) => {
        expect(new Headers(init?.headers).get('authorization')).toBe('Custom explicit credential');
        return streamResponse(['data: [DONE]\n\n']);
      },
    });
    await collect(provider);
  });

  it('maps end, length, and unknown finish reasons', async () => {
    for (const [finishReason, stopReason] of [
      ['stop', 'end'],
      ['length', 'length'],
      ['content_filter', 'other'],
    ] as const) {
      const provider = new OpenAICompatProvider({
        baseUrl: 'http://localhost:11434/v1',
        fetch: async () => streamResponse([
          `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: finishReason }] })}\n\n`,
        ]),
      });
      await expect(collect(provider)).resolves.toEqual([{ type: 'done', stopReason }]);
    }
  });

  it('marks HTTP 429 retryable and does not expose the API key', async () => {
    const provider = new OpenAICompatProvider({
      baseUrl: 'https://api.example.test/v1',
      apiKey: 'must-not-leak',
      fetch: async () => new Response('bad key: must-not-leak', { status: 429 }),
    });
    let failure: unknown;
    try {
      await collect(provider);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(ModelProviderError);
    expect(failure).toMatchObject({ status: 429, retryable: true });
    expect((failure as Error).message).toContain('[REDACTED]');
    expect((failure as Error).message).not.toContain('must-not-leak');
  });

  it('passes the caller abort signal to fetch', async () => {
    const controller = new AbortController();
    let passedSignal: AbortSignal | null | undefined;
    const provider = new OpenAICompatProvider({
      baseUrl: 'http://localhost:11434/v1',
      fetch: async (_url, init) => {
        passedSignal = init?.signal;
        return streamResponse(['data: [DONE]\n\n']);
      },
    });
    await collectWithSignal(provider, controller.signal);
    expect(passedSignal).toBe(controller.signal);
  });

  it('lists model ids from the models endpoint', async () => {
    let capturedUrl = '';
    let capturedMethod = '';
    let capturedHeaders: Headers | undefined;
    const provider = new OpenAICompatProvider({
      baseUrl: 'https://api.example.test/v1/',
      apiKey: 'secret-key',
      fetch: async (url, init) => {
        capturedUrl = String(url);
        capturedMethod = String(init?.method);
        capturedHeaders = new Headers(init?.headers);
        return Response.json({ data: [{ id: 'alpha' }, { id: 'beta' }] });
      },
    });
    await expect(provider.listModels?.()).resolves.toEqual(['alpha', 'beta']);
    expect(capturedUrl).toBe('https://api.example.test/v1/models');
    expect(capturedMethod).toBe('GET');
    expect(capturedHeaders?.has('content-type')).toBe(false);
  });
});

async function collectWithSignal(provider: OpenAICompatProvider, signal: AbortSignal) {
  for await (const event of provider.stream({ ...request, signal })) void event;
}
