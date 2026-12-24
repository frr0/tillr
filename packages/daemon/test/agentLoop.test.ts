import { describe, expect, it } from 'vitest';
import type { StreamEventPayload } from '@tillr/shared';
import { AgentLoop, type ToolExecutor } from '../src/native/agentLoop.js';
import { NativeAgentProcess, tillrToolExecutor } from '../src/native/nativeProcess.js';
import {
  ModelProviderError,
  type ChatMessage,
  type ChatRequest,
  type ModelProvider,
  type ModelStreamEvent,
} from '../src/native/modelProvider.js';
import { TillrMcpHost } from '../src/tillrMcp/host.js';

type Step = ModelStreamEvent[] | ((req: ChatRequest) => AsyncIterable<ModelStreamEvent>) | Error;

function scripted(steps: Step[]): ModelProvider & { requests: ChatRequest[] } {
  const requests: ChatRequest[] = [];
  let i = 0;
  return {
    id: 'fake',
    requests,
    stream(req) {
      requests.push({ ...req, messages: [...req.messages] });
      const step = steps[i++] ?? [{ type: 'done', stopReason: 'end' }];
      if (step instanceof Error) {
        return (async function* () {
          throw step;
        })();
      }
      if (typeof step === 'function') return step(req);
      return (async function* () {
        for (const ev of step) yield ev;
      })();
    },
  };
}

const done = (stopReason: 'end' | 'tool_calls' | 'length' = 'end', usage = { inputTokens: 10, outputTokens: 5 }) =>
  ({ type: 'done', stopReason, usage }) as ModelStreamEvent;
const call = (id: string, name: string, args: unknown = {}) =>
  ({ type: 'tool_call', call: { id, name, arguments: args } }) as ModelStreamEvent;

function tools(handler: ToolExecutor['call'], names = ['echo']): ToolExecutor {
  return {
    specs: () => names.map((name) => ({ name, description: name, parameters: { type: 'object' } })),
    call: handler,
  };
}

function make(provider: ModelProvider, extra: Partial<ConstructorParameters<typeof AgentLoop>[0]> = {}) {
  const events: StreamEventPayload[] = [];
  const loop = new AgentLoop({ provider, model: 'm', onEvent: (e) => events.push(e), ...extra });
  return { loop, events };
}

describe('AgentLoop', () => {
  it('runs a plain text turn', async () => {
    const p = scripted([[{ type: 'thinking_delta', text: 'hm' }, { type: 'text_delta', text: 'hi' }, done()]]);
    const { loop, events } = make(p, { systemPrompt: 'sys' });
    await loop.runTurn('hello', new AbortController().signal);
    expect(events.map((e) => e.type)).toEqual(['thinking_delta', 'text_delta', 'turn_complete']);
    expect(events.at(-1)).toMatchObject({ type: 'turn_complete', usage: '10 in | 5 out' });
    expect(loop.getMessages()).toEqual([
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'hi' },
    ]);
  });

  it('round-trips a tool call and sums usage', async () => {
    const p = scripted([
      [call('c1', 'echo', { a: 1 }), done('tool_calls')],
      [{ type: 'text_delta', text: 'ok' }, done()],
    ]);
    const seen: unknown[] = [];
    const { loop, events } = make(p, {
      tools: tools(async (_n, args) => {
        seen.push(args);
        return { output: 'pong', isError: false };
      }),
    });
    await loop.runTurn('go', new AbortController().signal);
    expect(seen).toEqual([{ a: 1 }]);
    expect(events.map((e) => e.type)).toEqual(['tool_use', 'tool_result', 'text_delta', 'turn_complete']);
    expect(events.at(-1)).toMatchObject({ usage: '20 in | 10 out' });
    expect(p.requests[1].messages.at(-1)).toEqual({ role: 'tool', toolCallId: 'c1', content: 'pong' });
    expect(p.requests[0].tools?.[0].name).toBe('echo');
  });

  it('answers unknown tools with an error result', async () => {
    const p = scripted([[call('c1', 'nope'), done('tool_calls')], [done()]]);
    const { loop, events } = make(p, { tools: tools(async () => ({ output: 'x', isError: false })) });
    await loop.runTurn('go', new AbortController().signal);
    expect(events.find((e) => e.type === 'tool_result')).toMatchObject({ isError: true, output: 'Unknown tool: nope' });
  });

  it('turns a throwing tool into an error result', async () => {
    const p = scripted([[call('c1', 'echo'), done('tool_calls')], [done()]]);
    const { loop, events } = make(p, {
      tools: tools(async () => {
        throw new Error('boom');
      }),
    });
    await loop.runTurn('go', new AbortController().signal);
    expect(events.find((e) => e.type === 'tool_result')).toMatchObject({ isError: true, output: 'boom' });
    expect(events.at(-1)?.type).toBe('turn_complete');
  });

  it('stops at maxSteps with an error event', async () => {
    const steps: Step[] = Array.from({ length: 5 }, (_, i) => [call(`c${i}`, 'echo'), done('tool_calls')]);
    const p = scripted(steps);
    const { loop, events } = make(p, { maxSteps: 2, tools: tools(async () => ({ output: 'x', isError: false })) });
    await loop.runTurn('go', new AbortController().signal);
    expect(p.requests).toHaveLength(2);
    expect(events.filter((e) => e.type === 'error')).toHaveLength(1);
    expect(events.at(-1)?.type).toBe('turn_complete');
  });

  it('aborts mid-stream without dangling tool calls', async () => {
    const ac = new AbortController();
    const p = scripted([
      () =>
        (async function* () {
          yield { type: 'text_delta', text: 'par' } as ModelStreamEvent;
          yield call('c1', 'echo');
          ac.abort();
          throw new Error('aborted');
        })(),
    ]);
    const { loop, events } = make(p, { tools: tools(async () => ({ output: 'x', isError: false })) });
    await loop.runTurn('go', ac.signal);
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(events.at(-1)?.type).toBe('turn_complete');
    expect(loop.getMessages().some((m) => m.role === 'assistant' && m.toolCalls)).toBe(false);
  });

  it('adds synthetic cancelled results when aborted between tool calls', async () => {
    const ac = new AbortController();
    const p = scripted([[call('c1', 'echo'), call('c2', 'echo'), done('tool_calls')]]);
    const { loop } = make(p, {
      tools: tools(async () => {
        ac.abort();
        return { output: 'first', isError: false };
      }),
    });
    await loop.runTurn('go', ac.signal);
    const msgs = loop.getMessages();
    expect(msgs.filter((m) => m.role === 'tool').map((m) => (m as { toolCallId: string }).toolCallId)).toEqual(['c1', 'c2']);
  });

  it('emits provider errors and retries once when retryable', async () => {
    const p = scripted([
      new ModelProviderError('rate', { retryable: true }),
      [{ type: 'text_delta', text: 'ok' }, done()],
    ]);
    const a = make(p);
    await a.loop.runTurn('x', new AbortController().signal);
    expect(a.events.some((e) => e.type === 'error')).toBe(false);

    const b = make(scripted([new ModelProviderError('bad', { status: 400 })]));
    await b.loop.runTurn('x', new AbortController().signal);
    expect(b.events.map((e) => e.type)).toEqual(['error', 'turn_complete']);
  });

  it('keeps history alternating when a turn fails before any reply', async () => {
    const p = scripted([new ModelProviderError('bad', { status: 400 }), [{ type: 'text_delta', text: 'hi' }, done()]]);
    const { loop } = make(p);
    await loop.runTurn('first', new AbortController().signal);
    expect(loop.getMessages()).toEqual([]);
    await loop.runTurn('second', new AbortController().signal);
    expect(loop.getMessages().map((m) => m.role)).toEqual(['user', 'assistant']);
  });

  it('seeds history', async () => {
    const p = scripted([[done()]]);
    const { loop } = make(p, { systemPrompt: 's', history: [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }] });
    await loop.runTurn('c', new AbortController().signal);
    expect(p.requests[0].messages.map((m) => m.content)).toEqual(['s', 'a', 'b', 'c']);
  });
});

describe('helm toolbox', () => {
  it('lists native specs without approve/delegate and with JSON Schema', () => {
    const host = new TillrMcpHost({ emit: () => {} });
    const specs = host.listToolSpecs();
    expect(specs.map((s) => s.name).sort()).toEqual(['ask_user', 'checkpoint', 'handoff', 'request_approval']);
    const ask = specs.find((s) => s.name === 'ask_user')!;
    expect(ask.parameters).toMatchObject({
      type: 'object',
      properties: {
        question: { type: 'string' },
        questions: { type: 'array' },
      },
    });
    expect(ask.parameters).not.toHaveProperty('$schema');
  });

  it('calls checkpoint, validates args and rejects non-native tools', async () => {
    const host = new TillrMcpHost({ emit: () => {}, checkpoint: async (s) => ({ ref: `r/${s}`, seq: 3 }) });
    const sig = new AbortController().signal;
    expect(await host.callTool('s1', 'checkpoint', { label: 'x' }, sig)).toEqual({
      output: 'Created checkpoint r/s1 at seq 3.',
      isError: false,
    });
    expect((await host.callTool('s1', 'ask_user', {}, sig)).isError).toBe(true);
    expect((await host.callTool('s1', 'approve', { tool_name: 'x', input: {} }, sig)).output).toMatch(/Unknown tool/);
  });

  it('ask_user waits for a resolution', async () => {
    const events: StreamEventPayload[] = [];
    const host = new TillrMcpHost({ emit: (_s, e) => events.push(e) });
    const pending = host.callTool('s1', 'ask_user', { question: 'q?' }, new AbortController().signal);
    await new Promise((r) => setTimeout(r, 10));
    const req = events.find((e) => e.type === 'user_question') as { requestId: string };
    expect(host.registry.resolve('s1', req.requestId, { outcome: 'answered', answer: 'yes' })).toBe('ok');
    expect(await pending).toEqual({ output: 'yes', isError: false });
  });
});

describe('NativeAgentProcess', () => {
  it('runs queued messages in order and fires exit on kill', async () => {
    const p = scripted([
      [{ type: 'text_delta', text: 'one' }, done()],
      [{ type: 'text_delta', text: 'two' }, done()],
    ]);
    const proc = new NativeAgentProcess({ provider: p, model: 'm' });
    const events: StreamEventPayload[] = [];
    let exit: unknown;
    proc.onEvent((e) => events.push(e));
    proc.onExit((code, sig) => (exit = [code, sig]));
    proc.sendUserMessage('a');
    proc.sendUserMessage('b');
    for (let i = 0; i < 100 && events.filter((e) => e.type === 'turn_complete').length < 2; i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(events.filter((e) => e.type === 'text_delta').map((e) => (e as { text: string }).text)).toEqual(['one', 'two']);
    proc.kill();
    expect(exit).toEqual([0, null]);
  });

  it('cancel aborts the running turn', async () => {
    const p = scripted([
      (req) =>
        (async function* () {
          yield { type: 'text_delta', text: 'x' } as ModelStreamEvent;
          await new Promise<void>((resolve) => req.signal?.addEventListener('abort', () => resolve()));
          throw new Error('aborted');
        })(),
    ]);
    const proc = new NativeAgentProcess({ provider: p, model: 'm' });
    const events: StreamEventPayload[] = [];
    proc.onEvent((e) => events.push(e));
    proc.sendUserMessage('a');
    await new Promise((r) => setTimeout(r, 20));
    proc.cancel();
    for (let i = 0; i < 100 && !events.some((e) => e.type === 'turn_complete'); i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(events.at(-1)?.type).toBe('turn_complete');
    expect(events.some((e) => e.type === 'error')).toBe(false);
  });

  it('emits nothing after kill during an in-flight turn', async () => {
    const p = scripted([
      (req) =>
        (async function* () {
          yield { type: 'text_delta', text: 'x' } as ModelStreamEvent;
          await new Promise<void>((resolve) => req.signal?.addEventListener('abort', () => resolve()));
          throw new Error('aborted');
        })(),
    ]);
    const proc = new NativeAgentProcess({ provider: p, model: 'm' });
    const events: string[] = [];
    proc.onEvent((e) => events.push(e.type));
    proc.onExit(() => events.push('exit'));
    proc.sendUserMessage('a');
    await new Promise((r) => setTimeout(r, 20));
    proc.kill();
    await new Promise((r) => setTimeout(r, 30));
    expect(events.at(-1)).toBe('exit');
  });

  it('bridges to the helm toolbox', async () => {
    const host = new TillrMcpHost({ emit: () => {}, checkpoint: async () => ({ ref: 'r', seq: 1 }) });
    const ex = tillrToolExecutor(host, 's1');
    expect(ex.specs().length).toBe(4);
    expect((await ex.call('checkpoint', {}, new AbortController().signal)).output).toContain('r at seq 1');
  });
});

describe('AgentLoop history budget', () => {
  it('trims the request copy but keeps in-memory messages', async () => {
    const provider = scripted([
      [{ type: 'text_delta', text: 'a1' }, done()],
      [{ type: 'text_delta', text: 'a2' }, done()],
      [{ type: 'text_delta', text: 'a3' }, done()],
    ]);
    const loop = new AgentLoop({
      provider,
      model: 'm',
      systemPrompt: 'sys',
      historyBudgetTokens: 120,
      onEvent: () => {},
    });
    const ac = new AbortController();
    const filler = 'y'.repeat(200);
    await loop.runTurn(`one ${filler}`, ac.signal);
    await loop.runTurn(`two ${filler}`, ac.signal);
    await loop.runTurn('three', ac.signal);
    const last = provider.requests[2].messages;
    expect(last[0].role).toBe('system');
    expect(JSON.stringify(last)).toContain('omitted to fit the context budget');
    expect(JSON.stringify(last)).not.toContain('one yyy');
    expect(loop.getMessages()).toHaveLength(7);
    expect(JSON.stringify(loop.getMessages())).toContain('one yyy');
  });

  it('trims a long resumed history on load', () => {
    const history: ChatMessage[] = [];
    for (let i = 0; i < 10; i++) {
      history.push({ role: 'user', content: `q${i} ${'z'.repeat(400)}` }, { role: 'assistant', content: 'a' });
    }
    const loop = new AgentLoop({ provider: scripted([]), model: 'm', historyBudgetTokens: 300, onEvent: () => {}, history });
    const msgs = loop.getMessages();
    expect(msgs.length).toBeLessThan(history.length);
    expect(msgs[0].role).toBe('user');
    expect(JSON.stringify(msgs[0])).toContain('omitted');
  });
});
