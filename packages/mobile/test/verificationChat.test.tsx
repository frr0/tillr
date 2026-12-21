import { describe, it, expect, vi } from 'vitest';
import { render, screen, act } from '@testing-library/react';
import type { ChatMessage, SequencedEvent, StreamEventPayload } from '@shellgui/shared';
import type { ShellGuiClient, StreamHandlers } from '../src/api/client';
import { ChatScreen } from '../src/screens/ChatScreen';

const initialMessages: ChatMessage[] = [
  { id: 'u1', role: 'user', text: 'do it', createdAt: '2026-12-01T10:00:00Z' },
  { id: 'a1', role: 'assistant', text: 'done', createdAt: '2026-12-01T10:00:01Z' },
];

function setup(messages: ChatMessage[] = initialMessages) {
  let handlers: StreamHandlers | null = null;
  const client = {
    listCheckpoints: vi.fn().mockResolvedValue({ checkpoints: [] }),
    connectStream: vi.fn((_id: string, _seq: number, h: StreamHandlers) => {
      handlers = h;
      h.onStatus?.('connected');
      return { close: vi.fn() };
    }),
    sendMessage: vi.fn(),
    cancelSupervisor: vi.fn().mockResolvedValue({ cancelled: true }),
    runSupervisor: vi.fn().mockResolvedValue({ started: true }),
  } as unknown as ShellGuiClient;
  render(
    <ChatScreen client={client} sessionId="session-1" agent="claude" projectName="shellgui" title="T" initialMessages={messages} onBack={() => {}} />,
  );
  let seq = 0;
  const emit = async (event: StreamEventPayload, forceSeq?: number) => act(async () => {
    seq = forceSeq ?? seq + 1;
    handlers?.onEvent({ seq, timestamp: '2026-12-01T10:05:00Z', event } as SequencedEvent);
    await Promise.resolve();
  });
  return { client, emit };
}

const fail = { command: 'npm test', exitCode: 1, durationMs: 9000, outputTail: 'boom' };
const ok = { command: 'npm test', exitCode: 0, durationMs: 3000, outputTail: '' };
const v = (phase: 'running' | 'passed' | 'failed' | 'gave_up' | 'skipped', attempt: number, results = [] as typeof fail[], extra = {}): StreamEventPayload =>
  ({ type: 'verification', phase, attempt, maxRetries: 3, results, ...extra });

describe('ChatScreen verification events', () => {
  it('renders running → failed → supervisor message → running → passed and hides skipped', async () => {
    const { emit } = setup();
    await emit(v('skipped', 0));
    expect(screen.queryByTestId('verification-card')).not.toBeInTheDocument();
    await emit(v('running', 0));
    expect(screen.getByText(/Verifying/)).toBeInTheDocument();
    await emit(v('failed', 0, [fail]));
    expect(screen.getByText('✖ Verification failed')).toBeInTheDocument();
    await emit({ type: 'user_message', text: 'Verification failed (attempt 1/3):\n$ npm test (exit 1)\nboom\nFix it', source: 'supervisor' });
    expect(screen.getByText('↻ Sent to the agent (attempt 1/3)')).toBeInTheDocument();
    expect(screen.getByTestId('supervisor-message')).toHaveTextContent('🛡 Supervisor');
    await emit(v('running', 1));
    await emit(v('passed', 1, [ok]));
    const cards = screen.getAllByTestId('verification-card');
    expect(cards.map((c) => c.getAttribute('data-phase'))).toEqual(['failed', 'passed']);
    // Card anchored after the assistant message, before the supervisor follow-up.
    const flow = screen.getByText('done').compareDocumentPosition(cards[0]);
    expect(flow & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('shows a gave_up card and does not duplicate cards when events are replayed', async () => {
    const { emit } = setup();
    await emit(v('running', 0), 5);
    await emit(v('failed', 0, [fail]), 6);
    await emit(v('gave_up', 0, [fail], { reason: 'max_retries' }), 7);
    // Replay after reconnect delivers the same seqs again.
    await emit(v('running', 0), 5);
    await emit(v('failed', 0, [fail]), 6);
    await emit(v('gave_up', 0, [fail], { reason: 'max_retries' }), 7);
    expect(screen.getAllByTestId('verification-card')).toHaveLength(2);
    expect(screen.getByText(/Supervisor stopped: max retries reached/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry now' })).toBeInTheDocument();
  });

  it('auto-scrolls when a verification card is appended or updated', async () => {
    const spy = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(500);
    try {
      const { emit } = setup();
      await emit(v('running', 0), 5);
      const list = document.querySelector('[data-verification-phase]') as HTMLElement;
      list.scrollTop = 0;
      await emit(v('failed', 0, [fail]), 6);
      expect(list.scrollTop).toBe(500);
    } finally {
      spy.mockRestore();
    }
  });

  it('exposes the live verification state', async () => {
    const { emit, client } = setup();
    await emit(v('running', 2));
    expect(document.querySelector('[data-verification-phase="running"]')).not.toBeNull();
    expect(client).toBeDefined();
  });
});
