import { describe, expect, it } from 'vitest';
import type { HarnessEvent, ImageAttachment, StreamEventPayload } from '@shellgui/shared';
import { historyFromLog } from '../src/native/historyFromLog.js';
import {
  MAX_IMAGES_PER_MESSAGE,
  MAX_IMAGE_BYTES,
  validateImages,
} from '../src/native/nativeImages.js';
import { NativeAgentProcess } from '../src/native/nativeProcess.js';
import { NativeAdapter } from '../src/native/nativeAdapter.js';
import { OpenAICompatProvider } from '../src/native/openaiCompatProvider.js';
import type { ChatRequest, ModelProvider, ModelStreamEvent } from '../src/native/modelProvider.js';

const png: ImageAttachment = { name: 'a.png', mimeType: 'image/png', dataBase64: 'aGVsbG8=' };

let seqCounter = 0;
function rec(event: StreamEventPayload, sessionSeq?: number): HarnessEvent {
  seqCounter++;
  return {
    v: 1, id: `id${seqCounter}`, seq: seqCounter, ...(sessionSeq !== undefined ? { sessionSeq } : {}),
    ts: 0, agent: 'native', conversationId: 'c', sessionId: 's', event,
  };
}

function scripted(replies: ModelStreamEvent[][]): ModelProvider & { requests: ChatRequest[] } {
  const requests: ChatRequest[] = [];
  let i = 0;
  return {
    id: 'fake',
    requests,
    stream(req) {
      requests.push({ ...req, messages: [...req.messages] });
      const evs = replies[i++] ?? [{ type: 'done', stopReason: 'end' }];
      return (async function* () { for (const e of evs) yield e; })();
    },
  };
}
const reply = (text: string): ModelStreamEvent[] => [{ type: 'text_delta', text }, { type: 'done', stopReason: 'end' }];

describe('OpenAICompatProvider image parts', () => {
  it('serializes image parts as image_url data URLs', async () => {
    let body: any;
    const provider = new OpenAICompatProvider({
      baseUrl: 'http://x/v1',
      fetch: async (_u, init) => {
        body = JSON.parse(String(init?.body));
        return new Response('data: [DONE]\n\n');
      },
    });
    for await (const _ of provider.stream({
      model: 'm',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image', mimeType: 'image/png', dataBase64: 'AAAA' }] }],
    })) void _;
    expect(body.messages[0].content).toEqual([
      { type: 'text', text: 'look' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
    ]);
  });
});

describe('validateImages', () => {
  it('accepts allowed images and normalizes mime', () => {
    const r = validateImages([{ ...png, mimeType: 'IMAGE/PNG' }]);
    expect(r).toEqual({ ok: true, images: [{ type: 'image', mimeType: 'image/png', dataBase64: 'aGVsbG8=', name: 'a.png' }] });
  });
  it('rejects bad mime, too many and oversized images', () => {
    expect(validateImages([{ ...png, mimeType: 'image/svg+xml' }])).toMatchObject({ ok: false });
    expect(validateImages(Array(MAX_IMAGES_PER_MESSAGE + 1).fill(png))).toMatchObject({ ok: false });
    const big = { ...png, dataBase64: 'A'.repeat(Math.ceil(((MAX_IMAGE_BYTES + 10) * 4) / 3)) };
    expect(validateImages([big])).toMatchObject({ ok: false, message: expect.stringContaining('too large') });
    expect(validateImages([{ ...png, dataBase64: '!!notb64' }])).toMatchObject({ ok: false });
    expect(validateImages([{ ...png, dataBase64: 'AA=' }])).toMatchObject({ ok: false });
  });
  it('enforces the aggregate cap across individually valid images', () => {
    const four = { ...png, dataBase64: 'A'.repeat(Math.floor((4 * 1024 * 1024 * 4) / 3 / 4) * 4) };
    expect(validateImages([four, four, four])).toMatchObject({ ok: true });
    const r = validateImages([four, four, four, four]);
    expect(r).toMatchObject({ ok: false, message: expect.stringContaining('in total') });
  });
  it('accepts an image-only message', async () => {
    const provider = scripted([reply('ok')]);
    const proc = new NativeAgentProcess({ provider, model: 'm' });
    await new Promise<void>((resolve) => {
      proc.onEvent((e) => e.type === 'turn_complete' && resolve());
      proc.sendUserMessage('', [png]);
    });
    expect(provider.requests[0].messages.at(-1)).toEqual({
      role: 'user',
      content: [{ type: 'image', mimeType: 'image/png', dataBase64: 'aGVsbG8=', name: 'a.png' }],
    });
  });
  it('orders a rejection after a running turn', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const provider: ModelProvider = {
      id: 'slow',
      stream: () => (async function* () { await gate; yield* reply('ok'); })(),
    };
    const proc = new NativeAgentProcess({ provider, model: 'm' });
    const types: string[] = [];
    proc.onEvent((e) => types.push(e.type));
    proc.sendUserMessage('first');
    proc.sendUserMessage('bad', [{ ...png, mimeType: 'text/plain' }]);
    await new Promise((r) => setTimeout(r, 5));
    expect(types).not.toContain('error');
    release();
    await new Promise((r) => setTimeout(r, 20));
    expect(types.filter((t) => t === 'turn_complete')).toHaveLength(2);
    expect(types.indexOf('error')).toBeGreaterThan(types.indexOf('text_delta'));
  });
});

describe('NativeAgentProcess images', () => {
  it('sends accepted images to the provider and rejects invalid ones with an event', async () => {
    const provider = scripted([reply('ok')]);
    const proc = new NativeAgentProcess({ provider, model: 'm' });
    const events: StreamEventPayload[] = [];
    proc.onEvent((e) => events.push(e));
    proc.sendUserMessage('bad', [{ ...png, mimeType: 'application/pdf' }]);
    await new Promise((r) => setTimeout(r, 0));
    expect(events.map((e) => e.type)).toEqual(['error', 'turn_complete']);
    expect(provider.requests).toHaveLength(0);

    await new Promise<void>((resolve) => {
      proc.onEvent((e) => e.type === 'turn_complete' && events.length > 2 && resolve());
      proc.sendUserMessage('see', [png]);
    });
    expect(provider.requests[0].messages.at(-1)).toEqual({
      role: 'user',
      content: [{ type: 'text', text: 'see' }, { type: 'image', mimeType: 'image/png', dataBase64: 'aGVsbG8=', name: 'a.png' }],
    });
  });
});

describe('historyFromLog', () => {
  it('rebuilds a normal conversation', () => {
    const h = historyFromLog([
      rec({ type: 'user_message', text: 'hi' }, 1),
      rec({ type: 'text_delta', text: 'hel' }, 2),
      rec({ type: 'text_delta', text: 'lo' }, 3),
      rec({ type: 'turn_complete' }, 4),
    ]);
    expect(h).toEqual([{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }]);
  });

  it('rebuilds tool calls and drops dangling ones', () => {
    const h = historyFromLog([
      rec({ type: 'user_message', text: 'ls' }, 1),
      rec({ type: 'tool_use', id: 't1', name: 'a', input: { x: 1 } }, 2),
      rec({ type: 'tool_result', id: 't1', output: 'out' }, 3),
      rec({ type: 'tool_use', id: 't2', name: 'b', input: {} }, 4),
      rec({ type: 'tool_result', id: 't2', output: 'out2', isError: true }, 5),
      rec({ type: 'text_delta', text: 'done' }, 6),
      rec({ type: 'turn_complete' }, 7),
      rec({ type: 'user_message', text: 'again' }, 8),
      rec({ type: 'text_delta', text: 'partial' }, 9),
      rec({ type: 'tool_use', id: 't3', name: 'c', input: {} }, 10),
      rec({ type: 'turn_interrupted', reason: 'daemon_restart' as never, at: 'x' }, 11),
    ]);
    expect(h).toEqual([
      { role: 'user', content: 'ls' },
      { role: 'assistant', content: '', toolCalls: [{ id: 't1', name: 'a', arguments: { x: 1 } }, { id: 't2', name: 'b', arguments: {} }] },
      { role: 'tool', toolCallId: 't1', content: 'out' },
      { role: 'tool', toolCallId: 't2', content: 'out2' },
      { role: 'assistant', content: 'done' },
      { role: 'user', content: 'again' },
      { role: 'assistant', content: 'partial' },
    ]);
  });

  it('drops an unanswered user message and uses placeholders for images', () => {
    const h = historyFromLog([
      rec({ type: 'user_message', text: 'pic', images: [png] }, 1),
      rec({ type: 'text_delta', text: 'nice' }, 2),
      rec({ type: 'user_message', text: 'lost' }, 3),
    ]);
    expect(h).toHaveLength(2);
    expect(h[0].content).toContain('pic');
    expect(h[0].content).toContain('1 image attached earlier');
    expect(JSON.stringify(h)).not.toContain('aGVsbG8=');
  });

  it('honours rewound events', () => {
    const h = historyFromLog([
      rec({ type: 'user_message', text: 'one' }, 1),
      rec({ type: 'text_delta', text: 'A' }, 2),
      rec({ type: 'user_message', text: 'two' }, 3),
      rec({ type: 'text_delta', text: 'B' }, 4),
      rec({ type: 'rewound', seq: 3, conversationRewound: false }),
      rec({ type: 'user_message', text: 'three' }, 3),
      rec({ type: 'text_delta', text: 'C' }, 4),
    ]);
    expect(h.map((m) => m.content)).toEqual(['one', 'A', 'three', 'C']);
  });
});

describe('native resume end-to-end', () => {
  it('sends prior messages from the event log to the provider and announces the conversation id', async () => {
    const provider = scripted([reply('fine')]);
    const adapter = new NativeAdapter(
      () => ({ providerKeys: { native: 'sk-abc-1234567890' } }),
      () => undefined,
      () => provider,
      () => ({
        read: async (agent: string, id: string) => {
          expect([agent, id]).toEqual(['native', 'conv-1']);
          return [
            rec({ type: 'user_message', text: 'remember 42' }, 1),
            rec({ type: 'text_delta', text: 'noted' }, 2),
            rec({ type: 'turn_complete' }, 3),
          ];
        },
      }),
    );
    const proc = adapter.spawn({ cwd: '/tmp', conversationId: 'conv-1' });
    const events: StreamEventPayload[] = [];
    const done = new Promise<void>((resolve) =>
      proc.onEvent((e) => { events.push(e); if (e.type === 'turn_complete') resolve(); }),
    );
    proc.sendUserMessage('what number?');
    await done;
    expect(events[0]).toMatchObject({ type: 'session_started', conversationId: 'conv-1' });
    const msgs = provider.requests[0].messages;
    expect(msgs.map((m) => (m as { content: unknown }).content)).toEqual([
      expect.stringContaining('ShellGUI'),
      'remember 42',
      'noted',
      'what number?',
    ]);
  });

  it('reads history from historyConversationId when it differs from conversationId', async () => {
    const seen: string[] = [];
    const adapter = new NativeAdapter(
      () => ({ providerKeys: { native: 'sk-abc-1234567890' } }),
      () => undefined,
      () => scripted([reply('x')]),
      () => ({ read: async (_a: string, id: string) => { seen.push(id); return []; } }),
    );
    const proc = adapter.spawn({ cwd: '/tmp', conversationId: 'orig', historyConversationId: 'fork' });
    const ev = await new Promise<StreamEventPayload>((resolve) => proc.onEvent(resolve));
    expect(ev).toMatchObject({ type: 'session_started', conversationId: 'orig' });
    await new Promise<void>((resolve) => {
      proc.onEvent((e) => e.type === 'turn_complete' && resolve());
      proc.sendUserMessage('hi');
    });
    expect(seen).toEqual(['fork']);
  });

  it('reports a loadHistory failure and still runs the turn', async () => {
    const provider = scripted([reply('ok')]);
    const proc = new NativeAgentProcess({ provider, model: 'm', loadHistory: async () => { throw new Error('boom'); } });
    const events: StreamEventPayload[] = [];
    await new Promise<void>((resolve) => {
      proc.onEvent((e) => { events.push(e); if (e.type === 'turn_complete') resolve(); });
      proc.sendUserMessage('hi');
    });
    expect(events.find((e) => e.type === 'error')).toMatchObject({ message: expect.stringContaining('boom') });
    expect(provider.requests).toHaveLength(1);
  });

  it('mints a conversation id for new sessions', async () => {
    const adapter = new NativeAdapter(() => ({ providerKeys: { native: 'sk-abc-1234567890' } }), () => undefined, () => scripted([]));
    const proc = adapter.spawn({ cwd: '/tmp' });
    const ev = await new Promise<StreamEventPayload>((resolve) => proc.onEvent(resolve));
    expect(ev).toMatchObject({ type: 'session_started' });
    expect((ev as { conversationId?: string }).conversationId).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe('live vs resumed image history parity', () => {
  it('replaces image payloads with the resume placeholder after the turn', async () => {
    const { AgentLoop } = await import('../src/native/agentLoop.js');
    const provider = scripted([reply('ok'), reply('again')]);
    const loop = new AgentLoop({ provider, model: 'm', onEvent: () => {} });
    const v = validateImages([png]);
    if (!v.ok) throw new Error('invalid');
    await loop.runTurn('look', new AbortController().signal, v.images);
    expect(JSON.stringify(provider.requests[0].messages)).toContain('aGVsbG8=');
    await loop.runTurn('next', new AbortController().signal);
    expect(JSON.stringify(provider.requests[1].messages)).not.toContain('aGVsbG8=');
    const live = loop.getMessages();
    const resumed = historyFromLog([
      rec({ type: 'user_message', text: 'look', images: [png] }),
      rec({ type: 'text_delta', text: 'ok' }),
      rec({ type: 'user_message', text: 'next' }),
      rec({ type: 'text_delta', text: 'again' }),
    ]);
    expect(live).toEqual(resumed);
  });
});

describe('historyFromLog with unhydrated images', () => {
  it('keeps image names from metadata-only events', () => {
    const stored = { name: 'a.png', mimeType: 'image/png', blobHash: 'f'.repeat(64) } as unknown as ImageAttachment;
    const msgs = historyFromLog([
      rec({ type: 'user_message', text: 'look', images: [stored] }),
      rec({ type: 'text_delta', text: 'ok' }),
    ]);
    expect(msgs[0]).toEqual({ role: 'user', content: 'look\n[1 image attached earlier, not re-sent: a.png]' });
  });
});
