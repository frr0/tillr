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
      'lo ","reasoning_content":"Think"},"finish_reason":null}]}\n\n',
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
          toolCalls: [{ id: 'call-1', name: 'lookup', arguments: { q: 'x' } }],
        },
        { role: 'tool', toolCallId: 'call-1', content: 'found' },
      ],
      tools: [{ name: 'lookup', description: 'Find a value', parameters: { type: 'object' } }],
      maxTokens: 90,
      temperature: 0.2,
    };
    await collect(provider, shapeRequest).then(async () => {
      expect(capturedUrl).toBe('https://api.example.test/v1/chat/completions');
      expect(new Headers(capturedInit?.headers).get('authorization')).toBe('Bearer secret-key');
      expect(new Headers(capturedInit?.headers).get('x-custom')).toBe('value');
      expect(JSON.parse(String(capturedInit?.body))).toEqual({
        model: 'test-model',
        messages: [
          { role: 'assistant', content: null, tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' } }] },
          { role: 'tool', tool_call_id: 'call-1', content: 'found' },
        ],
        stream: true,
        stream_options: { include_usage: true },
        tools: [{ type: 'function', function: { name: 'lookup', description: 'Find a value', parameters: { type: 'object' } } }],
        max_tokens: 90,
        temperature: 0.2,
      });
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
      fetch: async () => new Response('rate limited', { status: 429 }),
    });
    const failure = collect(provider);
    await expect(failure).rejects.toBeInstanceOf(ModelProviderError);
    await expect(failure).rejects.toMatchObject({ status: 429, retryable: true });
    await expect(failure).rejects.not.toThrow('must-not-leak');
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
    const provider = new OpenAICompatProvider({
      baseUrl: 'https://api.example.test/v1/',
      apiKey: 'secret-key',
      fetch: async (url, init) => {
        capturedUrl = String(url);
        capturedMethod = String(init?.method);
        return Response.json({ data: [{ id: 'alpha' }, { id: 'beta' }] });
      },
    });
    await expect(provider.listModels?.()).resolves.toEqual(['alpha', 'beta']);
    expect(capturedUrl).toBe('https://api.example.test/v1/models');
    expect(capturedMethod).toBe('GET');
  });
});

async function collectWithSignal(provider: OpenAICompatProvider, signal: AbortSignal) {
  for await (const event of provider.stream({ ...request, signal })) void event;
}
