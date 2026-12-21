import {
  type ChatMessage,
  type ChatRequest,
  type ModelProvider,
  type ModelStreamEvent,
  ModelProviderError,
} from './modelProvider.js';

export interface OpenAICompatProviderOptions {
  id?: string;
  baseUrl: string;
  apiKey?: string;
  includeUsage?: boolean;
  fetch?: typeof fetch;
  headers?: Record<string, string>;
}

interface ToolCallAccumulator {
  id: string;
  name: string;
  arguments: string;
}

interface OpenAIChunk {
  choices?: Array<{
    delta?: {
      content?: unknown;
      reasoning_content?: unknown;
      reasoning?: unknown;
      tool_calls?: Array<{
        index: number;
        id?: string | null;
        function?: { name?: string | null; arguments?: string | null };
      }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

export class OpenAICompatProvider implements ModelProvider {
  readonly id: string;
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly includeUsage: boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly headers: Headers;

  constructor(options: OpenAICompatProviderOptions) {
    this.id = options.id ?? 'openai-compatible';
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.apiKey = options.apiKey;
    this.includeUsage = options.includeUsage ?? true;
    this.fetchImpl = options.fetch ?? fetch;
    this.headers = new Headers(options.headers);
    if (this.apiKey) this.headers.set('authorization', `Bearer ${this.apiKey}`);
  }

  async *stream(req: ChatRequest): AsyncIterable<ModelStreamEvent> {
    const body: Record<string, unknown> = {
      model: req.model,
      messages: req.messages.map(mapMessage),
      stream: true,
    };
    // Some OpenAI-compatible servers reject `stream_options` entirely, so omit it when disabled.
    if (this.includeUsage) body.stream_options = { include_usage: true };
    if (req.tools && req.tools.length > 0) {
      body.tools = req.tools.map((tool) => ({
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        },
      }));
    }
    if (req.maxTokens !== undefined) body.max_tokens = req.maxTokens;
    if (req.temperature !== undefined) body.temperature = req.temperature;

    const response = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: this.requestHeaders(true),
      body: JSON.stringify(body),
      signal: req.signal,
    });
    if (!response.ok) throw await this.responseError(response);
    if (!response.body) throw new ModelProviderError('Provider returned an empty response body');

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const tools = new Map<number, ToolCallAccumulator>();
    let lineBuffer = '';
    let eventData: string[] = [];
    let stopReason: 'end' | 'tool_calls' | 'length' | 'other' = 'other';
    let usage: { prompt_tokens?: number; completion_tokens?: number } | undefined;
    let finished = false;
    let streamEnded = false;

    const dispatch = (data: string): OpenAIChunk | undefined => {
      if (data === '[DONE]') {
        finished = true;
        return undefined;
      }
      try {
        return JSON.parse(data) as OpenAIChunk;
      } catch {
        return undefined;
      }
    };

    const processLine = (line: string): OpenAIChunk | undefined => {
      if (line === '') {
        const data = eventData.join('\n');
        eventData = [];
        return data ? dispatch(data) : undefined;
      }
      if (line.startsWith(':')) return undefined;
      if (line.startsWith('data:')) {
        eventData.push(line.slice(5).replace(/^ /, ''));
      }
      return undefined;
    };

    const applyChunk = function* (chunk: OpenAIChunk): Generator<ModelStreamEvent> {
      if (chunk.usage) usage = chunk.usage;
      const choice = chunk.choices?.[0];
      const delta = choice?.delta;
      if (typeof delta?.content === 'string' && delta.content.length > 0) {
        yield { type: 'text_delta', text: delta.content };
      }
      const thinking = typeof delta?.reasoning_content === 'string' && delta.reasoning_content.length > 0
        ? delta.reasoning_content
        : delta?.reasoning;
      if (typeof thinking === 'string' && thinking.length > 0) {
        yield { type: 'thinking_delta', text: thinking };
      }
      for (const fragment of delta?.tool_calls ?? []) {
        let tool = tools.get(fragment.index);
        if (!tool) {
          tool = { id: '', name: '', arguments: '' };
          tools.set(fragment.index, tool);
        }
        if (typeof fragment.id === 'string') tool.id += fragment.id;
        if (typeof fragment.function?.name === 'string') tool.name += fragment.function.name;
        if (typeof fragment.function?.arguments === 'string') tool.arguments += fragment.function.arguments;
      }
      if (choice?.finish_reason != null) {
        stopReason = mapStopReason(choice.finish_reason);
        for (const event of emitToolCalls(tools)) yield event;
      }
    };

    try {
      while (!finished) {
        const { value, done } = await reader.read();
        if (done) {
          streamEnded = true;
          break;
        }
        lineBuffer += decoder.decode(value, { stream: true });
        const lines = lineBuffer.split('\n');
        lineBuffer = lines.pop() ?? '';
        for (const rawLine of lines) {
          const chunk = processLine(rawLine.replace(/\r$/, ''));
          if (chunk) yield* applyChunk(chunk);
          if (finished) break;
        }
      }
      lineBuffer += decoder.decode();
      if (!finished && lineBuffer.length > 0) {
        const chunk = processLine(lineBuffer.replace(/\r$/, ''));
        if (chunk) yield* applyChunk(chunk);
      }
      if (!finished && eventData.length > 0) {
        const chunk = dispatch(eventData.join('\n'));
        eventData = [];
        if (chunk) yield* applyChunk(chunk);
      }
      for (const event of emitToolCalls(tools)) yield event;
      yield {
        type: 'done',
        stopReason,
        ...(usage && typeof usage.prompt_tokens === 'number' && typeof usage.completion_tokens === 'number'
          ? { usage: { inputTokens: usage.prompt_tokens, outputTokens: usage.completion_tokens } }
          : {}),
      };
    } finally {
      if (!streamEnded) await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }

  async listModels(signal?: AbortSignal): Promise<string[]> {
    const response = await this.fetchImpl(`${this.baseUrl}/models`, {
      method: 'GET',
      headers: this.requestHeaders(),
      signal,
    });
    if (!response.ok) throw await this.responseError(response);
    const payload = await response.json() as { data?: Array<{ id?: unknown }> };
    return (payload.data ?? []).flatMap((model) => typeof model.id === 'string' ? [model.id] : []);
  }

  private requestHeaders(jsonBody = false): Headers {
    const headers = new Headers(this.headers);
    if (jsonBody) headers.set('content-type', 'application/json');
    return headers;
  }

  private async responseError(response: Response): Promise<ModelProviderError> {
    let body = '';
    try {
      body = await response.text();
    } catch {
      // The status remains useful even when the response body cannot be read.
    }
    if (this.apiKey) body = body.split(this.apiKey).join('[REDACTED]');
    body = body.slice(0, 500);
    const message = `Provider request failed (${response.status})${body ? `: ${body}` : ''}`;
    const retryable = response.status === 408 || response.status === 409 || response.status === 429 || response.status >= 500;
    return new ModelProviderError(message, { status: response.status, retryable });
  }
}

function mapMessage(message: ChatMessage): Record<string, unknown> {
  if (message.role === 'tool') {
    return { role: 'tool', tool_call_id: message.toolCallId, content: message.content };
  }
  if (message.role === 'assistant' && message.toolCalls?.length) {
    return {
      role: 'assistant',
      content: message.content || null,
      tool_calls: message.toolCalls.map((call) => ({
        id: call.id,
        type: 'function',
        function: { name: call.name, arguments: JSON.stringify(call.arguments) ?? '{}' },
      })),
    };
  }
  if (message.role === 'user' && Array.isArray(message.content)) {
    return {
      role: 'user',
      content: message.content.map((part) =>
        part.type === 'text'
          ? { type: 'text', text: part.text }
          : { type: 'image_url', image_url: { url: `data:${part.mimeType};base64,${part.dataBase64}` } },
      ),
    };
  }
  return { role: message.role, content: message.content };
}

function mapStopReason(reason: string): 'end' | 'tool_calls' | 'length' | 'other' {
  if (reason === 'stop') return 'end';
  if (reason === 'tool_calls') return 'tool_calls';
  if (reason === 'length') return 'length';
  return 'other';
}

function emitToolCalls(tools: Map<number, ToolCallAccumulator>): ModelStreamEvent[] {
  const events: ModelStreamEvent[] = [];
  for (const [, tool] of [...tools.entries()].sort(([a], [b]) => a - b)) {
    const args: unknown = parseArguments(tool.arguments);
    events.push({ type: 'tool_call', call: { id: tool.id, name: tool.name, arguments: args } });
  }
  tools.clear();
  return events;
}

function parseArguments(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}
