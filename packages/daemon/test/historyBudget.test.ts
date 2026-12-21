import { describe, expect, it } from 'vitest';
import { estimateTokens, estimateTotal, fitHistory } from '../src/native/historyBudget.js';
import type { ChatMessage } from '../src/native/modelProvider.js';

const big = 'x'.repeat(400); // ~100 tokens
const turn = (n: number, withTool = false): ChatMessage[] => [
  { role: 'user', content: `q${n} ${big}` },
  ...(withTool
    ? ([
        { role: 'assistant', content: '', toolCalls: [{ id: `c${n}`, name: 't', arguments: {} }] },
        { role: 'tool', toolCallId: `c${n}`, content: big },
      ] as ChatMessage[])
    : []),
  { role: 'assistant', content: `a${n} ${big}` },
];
const sys: ChatMessage = { role: 'system', content: 'sys' };

describe('historyBudget', () => {
  it('estimates text and images', () => {
    expect(estimateTokens({ role: 'user', content: 'x'.repeat(40) })).toBe(14);
    expect(
      estimateTokens({ role: 'user', content: [{ type: 'image', mimeType: 'image/png', dataBase64: 'AAAA' }] }),
    ).toBeGreaterThanOrEqual(1000);
  });

  it('returns a copy unchanged when within budget', () => {
    const m = [sys, ...turn(1)];
    const out = fitHistory(m, 10_000);
    expect(out).toEqual(m);
    expect(out).not.toBe(m);
  });

  it('drops oldest whole turns, keeps system and adds a note', () => {
    const m = [sys, ...turn(1, true), ...turn(2, true), ...turn(3, true)];
    const budget = estimateTotal([sys, ...turn(3, true)]) + estimateTotal(turn(2, true)) + 5;
    const out = fitHistory(m, budget);
    expect(out[0]).toEqual(sys);
    expect(out[1].role).toBe('user');
    expect(out[1].content).toContain('[1 earlier turn omitted to fit the context budget]');
    expect(out[1].content).toContain('q2');
    expect(out.some((x) => x.role === 'tool' && x.toolCallId === 'c1')).toBe(false);
    expect(out.filter((x) => x.role === 'tool')).toHaveLength(2);
    expect(m[1].content).toBe(`q1 ${big}`); // input not mutated
  });

  it('always keeps the latest turn even when over budget', () => {
    const m = [sys, ...turn(1), ...turn(2, true)];
    const out = fitHistory(m, 1);
    expect(out).toHaveLength(1 + turn(2, true).length);
    expect(out[1].role).toBe('user');
    expect(out[1].content).toContain('q2');
  });

  it('prefixes the note into multipart user content', () => {
    const img = { type: 'image' as const, mimeType: 'image/png', dataBase64: 'A' };
    const m: ChatMessage[] = [...turn(1), { role: 'user', content: [{ type: 'text', text: 'look' }, img] }, { role: 'assistant', content: 'ok' }];
    const out = fitHistory(m, 10);
    expect(out[0].role).toBe('user');
    const parts = out[0].content as { type: string; text?: string }[];
    expect(parts[0].text).toContain('omitted');
    expect(parts).toHaveLength(3);
  });
});
