export interface TextPart {
  type: 'text';
  text: string;
}

export interface ImagePart {
  type: 'image';
  mimeType: string;
  dataBase64: string;
  /** Original file name; only used for the text placeholder that replaces the payload in history. */
  name?: string;
}

export type ContentPart = TextPart | ImagePart;

export type ChatMessage =
  | { role: 'system'; content: string }
  /** `content` is a plain string, or parts when the message carries images. */
  | { role: 'user'; content: string | ContentPart[] }
  | { role: 'assistant'; content: string; toolCalls?: ToolCall[] }
  | { role: 'tool'; toolCallId: string; content: string };

export interface ToolCall {
  id: string;
  name: string;
  arguments: unknown;
}

export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ModelUsage {
  inputTokens: number;
  outputTokens: number;
}

export type ModelStreamEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'thinking_delta'; text: string }
  | { type: 'tool_call'; call: ToolCall }
  | { type: 'done'; stopReason: 'end' | 'tool_calls' | 'length' | 'other'; usage?: ModelUsage };

export interface ChatRequest {
  model: string;
  messages: ChatMessage[];
  tools?: ToolSpec[];
  maxTokens?: number;
  temperature?: number;
  signal?: AbortSignal;
}

export interface ModelProvider {
  readonly id: string;
  stream(req: ChatRequest): AsyncIterable<ModelStreamEvent>;
  listModels?(signal?: AbortSignal): Promise<string[]>;
}

export class ModelProviderError extends Error {
  readonly status?: number;
  readonly retryable: boolean;

  constructor(message: string, options: { status?: number; retryable?: boolean } = {}) {
    super(message);
    this.name = 'ModelProviderError';
    this.status = options.status;
    this.retryable = options.retryable ?? false;
  }
}
