import type { ChatMessage } from './modelProvider.js';

/** Default context budget for the model history, before reserving room for the reply. */
export const DEFAULT_HISTORY_BUDGET_TOKENS = 100_000;
const IMAGE_TOKENS = 1000;
const MESSAGE_OVERHEAD = 4;

/** Cheap token estimate: ~4 chars per token, images at a fixed cost. */
export function estimateTokens(m: ChatMessage): number {
  let chars = 0;
  let extra = MESSAGE_OVERHEAD;
  if (typeof m.content === 'string') chars += m.content.length;
  else for (const p of m.content) {
    if (p.type === 'text') chars += p.text.length;
    else extra += IMAGE_TOKENS;
  }
  if (m.role === 'assistant' && m.toolCalls) {
    for (const c of m.toolCalls) chars += c.name.length + (JSON.stringify(c.arguments) ?? '').length;
  }
  return Math.ceil(chars / 4) + extra;
}

export function estimateTotal(messages: ChatMessage[]): number {
  return messages.reduce((n, m) => n + estimateTokens(m), 0);
}

/**
 * Trims `messages` to roughly `budgetTokens`, dropping the OLDEST whole turns first (a turn is a user
 * message plus the assistant/tool messages up to the next user message), so tool call/result pairs are
 * never split. The system prompt and the most recent turn are always kept, even if over budget. When
 * turns are dropped, a note is prefixed to the first kept user message. Returns a new array; the input
 * is never mutated.
 */
export function fitHistory(messages: ChatMessage[], budgetTokens: number): ChatMessage[] {
  const system = messages[0]?.role === 'system' ? [messages[0]] : [];
  const rest = messages.slice(system.length);
  if (estimateTotal(messages) <= budgetTokens) return [...messages];

  // Split into turns; anything before the first user message (should not happen) joins the first turn.
  const turns: ChatMessage[][] = [];
  for (const m of rest) {
    if (m.role === 'user' || turns.length === 0) turns.push([m]);
    else turns[turns.length - 1].push(m);
  }
  if (turns.length <= 1) return [...messages];

  let used = estimateTotal(system);
  let keepFrom = turns.length - 1;
  used += estimateTotal(turns[keepFrom]);
  while (keepFrom > 0) {
    const cost = estimateTotal(turns[keepFrom - 1]);
    if (used + cost > budgetTokens) break;
    used += cost;
    keepFrom--;
  }
  if (keepFrom === 0) return [...messages];

  const kept = turns.slice(keepFrom).flat();
  const note = `[${keepFrom} earlier turn${keepFrom === 1 ? '' : 's'} omitted to fit the context budget]`;
  const first = kept[0];
  if (first.role === 'user') {
    kept[0] = {
      role: 'user',
      content:
        typeof first.content === 'string'
          ? `${note}\n${first.content}`
          : [{ type: 'text', text: note }, ...first.content],
    };
  }
  return [...system, ...kept];
}
