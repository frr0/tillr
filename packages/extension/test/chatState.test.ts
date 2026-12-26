import { describe, expect, it } from 'vitest';
import type { StreamEventPayload } from '@tillr/shared';
import { chatReducer, initialChatState, type ChatState } from '../src/chatState';
import { seq } from './fakes';

const run = (events: StreamEventPayload[], state: ChatState = initialChatState) =>
  events.reduce((s, ev) => chatReducer(s, { type: 'event', event: seq(s.lastSeq + 1, ev) }), state);

describe('chatReducer', () => {
  it('streams text, thinking and tool calls into one reply', () => {
    const state = run([
      { type: 'user_message', text: 'hi' },
      { type: 'status_change', status: 'running' },
      { type: 'thinking_delta', text: 'hmm' },
      { type: 'text_delta', text: 'a' },
      { type: 'tool_use', id: 't', name: 'Read', input: {} },
      { type: 'tool_result', id: 't', output: 'boom', isError: true },
      { type: 'text_delta', text: 'b' },
      { type: 'turn_complete', conversationId: 'c1' },
    ]);
    expect(state.messages).toHaveLength(2);
    expect(state.messages[1]).toMatchObject({ text: 'ab', thinking: 'hmm', toolCalls: [{ status: 'error', output: 'boom' }] });
    expect(state.messages[1].parts?.map((p) => p.type)).toEqual(['text', 'tool', 'text']);
    expect(state).toMatchObject({ running: false, conversationId: 'c1' });
  });

  it('reports errors and ignores replayed events', () => {
    const state = run([{ type: 'text_delta', text: 'a' }, { type: 'error', message: 'nope' }]);
    expect(state.error).toBe('nope');
    expect(chatReducer(state, { type: 'event', event: seq(1, { type: 'text_delta', text: 'a' }) })).toBe(state);
  });

  it('tracks approvals and questions until resolved, without reopening them', () => {
    const approval: StreamEventPayload = { type: 'approval_requested', requestId: 'a', action: 'run' };
    let state = run([
      approval,
      { type: 'user_question', requestId: 'q1', question: '1?', questionIndex: 1, questionTotal: 2 },
      { type: 'user_question', requestId: 'q2', question: '2?', questionIndex: 2, questionTotal: 2 },
    ]);
    expect(state.approvals).toHaveLength(1);
    expect(state.questions).toHaveLength(2);
    state = run([{ type: 'mcp_request_resolved', requestId: 'a', outcome: 'approved' }, approval], state);
    expect(state.approvals).toHaveLength(0);
    state = chatReducer(state, { type: 'request_closed', requestId: 'q1' });
    expect(state.questions.map((q) => q.requestId)).toEqual(['q2']);
  });

  it('does not duplicate the turn replayed when reopening mid-turn', () => {
    const history = [
      { id: 'u', role: 'user' as const, text: 'go', createdAt: '' },
      { id: 'a', role: 'assistant' as const, text: 'partial', createdAt: '' },
    ];
    let state = chatReducer(initialChatState, { type: 'reset', history, resumeFromSeq: 4 });
    state = run([{ type: 'user_message', text: 'go' }, { type: 'text_delta', text: 'partial and more' }], state);
    expect(state.messages.map((m) => m.text)).toEqual(['go', 'partial and more']);
  });

  it('rebuilds history from the event log without reviving old requests', () => {
    const state = chatReducer(initialChatState, {
      type: 'reset',
      log: [
        { type: 'user_message', text: 'one' },
        { type: 'text_delta', text: 'first' },
        { type: 'approval_requested', requestId: 'old', action: 'x' },
        { type: 'user_message', text: 'two' },
        { type: 'text_delta', text: 'second' },
      ],
      resumeFromSeq: 9,
    });
    expect(state.messages.map((m) => m.text)).toEqual(['one', 'first', 'two', 'second']);
    expect(new Set(state.messages.map((m) => m.id)).size).toBe(4);
    expect(state).toMatchObject({ approvals: [], running: false, lastSeq: 9 });
  });
});
