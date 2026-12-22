import type { StreamEventPayload } from '@shellgui/shared';
import {
  ModelProviderError,
  type ChatMessage,
  type ImagePart,
  type ModelProvider,
  type ModelUsage,
  type ToolCall,
  type ToolSpec,
} from './modelProvider.js';
import { imagePlaceholder } from './historyFromLog.js';
import { DEFAULT_HISTORY_BUDGET_TOKENS, fitHistory } from './historyBudget.js';

export interface ToolExecutor {
  specs(): ToolSpec[];
  call(name: string, args: unknown, signal: AbortSignal): Promise<{ output: string; isError: boolean }>;
}

export interface AgentLoopOptions {
  provider: ModelProvider;
  model: string;
  systemPrompt?: string;
  tools?: ToolExecutor;
  /** Max model calls per turn. Default 25. */
  maxSteps?: number;
  maxTokens?: number;
  /** Approx. token budget for the history sent to the model (default 100k minus `maxTokens`). */
  historyBudgetTokens?: number;
  onEvent: (payload: StreamEventPayload) => void;
  /** Seed history (e.g. resumed from the event log). A leading system message is not added twice. */
  history?: ChatMessage[];
}

export const DEFAULT_MAX_STEPS = 25;
const CANCELLED_RESULT = 'Cancelled before the tool ran.';

function compact(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1).replace(/\.0$/, '')}K` : String(n);
}

export function formatUsage(u: ModelUsage): string | undefined {
  return u.inputTokens + u.outputTokens > 0
    ? `${compact(u.inputTokens)} in | ${compact(u.outputTokens)} out`
    : undefined;
}

/** Provider-agnostic agent loop: model call -> tool calls -> results -> model call, until done. */
export class AgentLoop {
  private messages: ChatMessage[];
  private readonly maxSteps: number;

  constructor(private readonly opts: AgentLoopOptions) {
    this.maxSteps = opts.maxSteps ?? DEFAULT_MAX_STEPS;
    this.messages = [];
    if (opts.systemPrompt) this.messages.push({ role: 'system', content: opts.systemPrompt });
    if (opts.history) this.loadHistory(opts.history);
  }

  /** Replaces the conversation (keeping the configured system prompt first). */
  loadHistory(history: ChatMessage[]): void {
    const rest = history.filter((m) => m.role !== 'system');
    const system = history.find((m) => m.role === 'system');
    const sys = this.opts.systemPrompt
      ? [{ role: 'system', content: this.opts.systemPrompt } as ChatMessage]
      : system
        ? [system]
        : [];
    this.messages = fitHistory([...sys, ...rest], this.budget());
  }

  private budget(): number {
    return this.opts.historyBudgetTokens ?? Math.max(0, DEFAULT_HISTORY_BUDGET_TOKENS - (this.opts.maxTokens ?? 0));
  }

  getMessages(): ChatMessage[] {
    return [...this.messages];
  }

  async runTurn(userText: string, signal: AbortSignal, images: ImagePart[] = []): Promise<void> {
    const emit = this.opts.onEvent;
    if (signal.aborted) {
      emit({ type: 'turn_complete' });
      return;
    }
    const turnStart = this.messages.length;
    this.messages.push({
      role: 'user',
      content: images.length > 0 ? [...(userText ? [{ type: 'text' as const, text: userText }] : []), ...images] : userText,
    });
    const specs = this.opts.tools?.specs() ?? [];
    const total: ModelUsage = { inputTokens: 0, outputTokens: 0 };
    let sawUsage = false;

    for (let step = 0; step < this.maxSteps; step++) {
      if (signal.aborted) break;
      let text = '';
      const calls: ToolCall[] = [];
      let stopReason: string = 'end';
      let failed = false;

      for (let attempt = 0; ; attempt++) {
        text = '';
        calls.length = 0;
        let emittedAny = false;
        try {
          const stream = this.opts.provider.stream({
            model: this.opts.model,
            messages: fitHistory(this.messages, this.budget()),
            ...(specs.length > 0 ? { tools: specs } : {}),
            ...(this.opts.maxTokens !== undefined ? { maxTokens: this.opts.maxTokens } : {}),
            signal,
          });
          for await (const ev of stream) {
            if (ev.type === 'text_delta') {
              text += ev.text;
              emittedAny = true;
              emit({ type: 'text_delta', text: ev.text });
            } else if (ev.type === 'thinking_delta') {
              emittedAny = true;
              emit({ type: 'thinking_delta', text: ev.text });
            } else if (ev.type === 'tool_call') {
              calls.push(ev.call);
            } else {
              stopReason = ev.stopReason;
              if (ev.usage) {
                sawUsage = true;
                total.inputTokens += ev.usage.inputTokens;
                total.outputTokens += ev.usage.outputTokens;
              }
            }
          }
          break;
        } catch (err) {
          if (signal.aborted) break;
          if (err instanceof ModelProviderError && err.retryable && attempt === 0 && !emittedAny) continue;
          emit({ type: 'error', message: (err as Error).message });
          failed = true;
          break;
        }
      }

      if (failed) {
        // Keep whatever partial text was streamed; drop dangling tool calls.
        if (text) this.messages.push({ role: 'assistant', content: text });
        break;
      }

      if (signal.aborted) {
        if (text) this.messages.push({ role: 'assistant', content: text });
        break;
      }

      this.messages.push({
        role: 'assistant',
        content: text,
        ...(calls.length > 0 ? { toolCalls: [...calls] } : {}),
      });

      if (calls.length === 0 || stopReason === 'length') {
        // A truncated reply cannot have trustworthy tool calls; answer them as cancelled.
        if (calls.length > 0) {
          for (const c of calls) this.pushToolResult(c.id, 'Not run: response was truncated (length).');
        }
        break;
      }

      for (const call of calls) {
        emit({ type: 'tool_use', id: call.id, name: call.name, input: call.arguments });
        if (signal.aborted) {
          this.pushToolResult(call.id, CANCELLED_RESULT);
          emit({ type: 'tool_result', id: call.id, output: CANCELLED_RESULT, isError: true });
          continue;
        }
        const res = await this.execute(call, signal);
        this.pushToolResult(call.id, res.output);
        emit({ type: 'tool_result', id: call.id, output: res.output, ...(res.isError ? { isError: true } : {}) });
      }
      if (signal.aborted) break;
      if (step === this.maxSteps - 1) {
        emit({ type: 'error', message: `Stopped after reaching the step limit (${this.maxSteps}).` });
      }
    }

    // Keep history alternating: drop the user message if the turn produced no assistant reply.
    if (this.messages.length === turnStart + 1) this.messages.pop();

    this.dropImagePayloads();

    const usage = sawUsage ? formatUsage(total) : undefined;
    emit({ type: 'turn_complete', ...(usage ? { usage } : {}) });
  }

  /** Once a turn is over, old image payloads become the same text placeholder a resumed history uses. */
  private dropImagePayloads(): void {
    this.messages = this.messages.map((m) => {
      if (m.role !== 'user' || typeof m.content === 'string') return m;
      const images = m.content.filter((p): p is ImagePart => p.type === 'image');
      if (images.length === 0) return m;
      const text = m.content.filter((p) => p.type === 'text').map((p) => (p as { text: string }).text).join('');
      const content = [text, imagePlaceholder(images.map((i) => i.name ?? ''))].filter(Boolean).join('\n');
      return { role: 'user', content };
    });
  }

  private pushToolResult(id: string, content: string): void {
    this.messages.push({ role: 'tool', toolCallId: id, content });
  }

  private async execute(call: ToolCall, signal: AbortSignal): Promise<{ output: string; isError: boolean }> {
    const tools = this.opts.tools;
    if (!tools || !tools.specs().some((s) => s.name === call.name)) {
      return { output: `Unknown tool: ${call.name}`, isError: true };
    }
    try {
      return await tools.call(call.name, call.arguments, signal);
    } catch (err) {
      return { output: (err as Error).message || 'Tool failed', isError: true };
    }
  }
}
