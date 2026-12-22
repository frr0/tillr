import type { HarnessEvent } from '@shellgui/shared';
import type { ChatMessage, ToolCall } from './modelProvider.js';

/** Text that stands in for image payloads in history; shared by the resumed and the live paths. */
export function imagePlaceholder(names: string[]): string {
  const n = names.length;
  return n > 0
    ? `[${n} image${n === 1 ? '' : 's'} attached earlier, not re-sent: ${names.map((x) => x || 'image').join(', ')}]`
    : '';
}

/**
 * Rebuilds the model conversation from the canonical event log of a native session.
 *
 * - `rewound` events drop earlier events at or after the rewound turn (sessionSeq >= seq), so only
 *   the events up to the current chain head contribute (forked logs are already truncated).
 * - Tool calls without a recorded result (interrupted turn) are dropped; partial assistant text is kept.
 * - A user message that never got an assistant reply is dropped, mirroring AgentLoop.
 * - Images are NOT re-sent: base64 payloads would bloat every request, so each image becomes a
 *   short text placeholder in the user message.
 */
export function historyFromLog(events: HarnessEvent[]): ChatMessage[] {
  const live: HarnessEvent[] = [];
  for (const rec of events) {
    if (rec.event.type === 'rewound') {
      const cut = rec.event.seq;
      for (let i = live.length - 1; i >= 0; i--) {
        const s = live[i].sessionSeq;
        if (s !== undefined && s >= cut) live.splice(i, 1);
      }
      continue;
    }
    live.push(rec);
  }

  const messages: ChatMessage[] = [];
  let turnStart = -1;
  let text = '';
  let calls: ToolCall[] = [];
  const results = new Map<string, string>();

  const closeStep = () => {
    const answered = calls.filter((c) => results.has(c.id));
    if (text || answered.length > 0) {
      messages.push({
        role: 'assistant',
        content: text,
        ...(answered.length > 0 ? { toolCalls: answered } : {}),
      });
      for (const c of answered) messages.push({ role: 'tool', toolCallId: c.id, content: results.get(c.id)! });
    }
    text = '';
    calls = [];
    results.clear();
  };
  const closeTurn = () => {
    closeStep();
    if (turnStart >= 0 && messages.length === turnStart + 1) messages.pop();
    turnStart = -1;
  };

  for (const { event } of live) {
    switch (event.type) {
      case 'user_message': {
        closeTurn();
        const note = imagePlaceholder((event.images ?? []).map((i) => i.name));
        const content = [event.text, note].filter(Boolean).join('\n');
        turnStart = messages.length;
        messages.push({ role: 'user', content });
        break;
      }
      case 'text_delta':
        if (calls.length > 0) closeStep();
        text += event.text;
        break;
      case 'tool_use':
        calls.push({ id: event.id, name: event.name, arguments: event.input });
        break;
      case 'tool_result':
        if (calls.some((c) => c.id === event.id)) results.set(event.id, event.output);
        break;
      default:
        break;
    }
  }
  closeTurn();
  return messages;
}
