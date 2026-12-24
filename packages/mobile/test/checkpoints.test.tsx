import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import type { ChatMessage, CheckpointListItem, SequencedEvent } from '@tillr/shared';
import type { TillrClient, StreamHandlers } from '../src/api/client';
import { ChatScreen } from '../src/screens/ChatScreen';

const initialMessages: ChatMessage[] = [
  { id: 'user-old', role: 'user', text: 'first prompt', createdAt: '2026-12-01T10:00:00Z' },
  { id: 'assistant-old', role: 'assistant', text: 'old answer', createdAt: '2026-12-01T10:00:01Z' },
  { id: 'user-new', role: 'user', text: 'second prompt', createdAt: '2026-12-01T10:01:00Z' },
  { id: 'assistant-new', role: 'assistant', text: 'new answer', createdAt: '2026-12-01T10:01:01Z' },
];

function setup(agent: 'agy' | 'claude' = 'claude', rewindImpl = vi.fn().mockResolvedValue({
  restoredFiles: ['src/a.ts', 'README.md'],
  conversationRewound: true,
  prompt: 'first prompt',
  safetyRef: 'safety-ref',
}), checkpointItems: CheckpointListItem[] = [
  { seq: 10, createdAt: '2026-12-01T10:00:00Z', label: 'first prompt', filesChanged: ['src/a.ts', 'README.md'] },
  { seq: 20, createdAt: '2026-12-01T10:01:00Z', label: 'second prompt', filesChanged: ['src/b.ts'] },
], worktreeBranch?: string, messages: ChatMessage[] = initialMessages, checkpointResponses?: CheckpointListItem[][]) {
  let handlers: StreamHandlers | null = null;
  const listCheckpoints = vi.fn();
  if (checkpointResponses) {
    checkpointResponses.forEach((items) => listCheckpoints.mockResolvedValueOnce({ checkpoints: items }));
    listCheckpoints.mockResolvedValue({ checkpoints: checkpointResponses[checkpointResponses.length - 1] ?? [] });
  } else {
    listCheckpoints.mockResolvedValue({ checkpoints: checkpointItems });
  }
  const sendMessage = vi.fn().mockResolvedValue({ ok: true });
  const client = {
    listCheckpoints,
    rewindSession: rewindImpl,
    connectStream: vi.fn((_id: string, _seq: number, streamHandlers: StreamHandlers) => {
      handlers = streamHandlers;
      streamHandlers.onStatus?.('connected');
      return { close: vi.fn() };
    }),
    sendMessage,
    cancelTurn: vi.fn().mockResolvedValue({ cancelled: true }),
  } as unknown as TillrClient;
  const view = render(
    <ChatScreen
      client={client}
      sessionId="session-1"
      agent={agent}
      projectName="shellgui"
      title="Test chat"
      worktreeBranch={worktreeBranch}
      initialMessages={messages}
      onBack={() => {}}
    />,
  );
  const emit = async (event: SequencedEvent) => act(async () => {
    handlers?.onEvent(event);
    await Promise.resolve();
  });
  const emitSync = (event: SequencedEvent) => handlers?.onEvent(event);
  return { ...view, client, listCheckpoints, rewindImpl, sendMessage, emit, emitSync };
}

describe('checkpoint rewind UI', () => {
  it('hides rewind controls when the workspace has no checkpoints', async () => {
    const mock = setup('claude', undefined, []);
    await waitFor(() => expect(mock.listCheckpoints).toHaveBeenCalled());
    const buttons = screen.queryAllByRole('button', { name: /message options/i });
    expect(buttons.length).toBeGreaterThan(0);
    for (const button of buttons) {
      fireEvent.click(button);
      expect(screen.queryByRole('menuitem', { name: /rewind to here/i })).not.toBeInTheDocument();
      fireEvent.keyDown(window, { key: 'Escape' });
    }
  });

  it('matches same-time historical prompts by label text, not timestamp or order', async () => {
    const sameTimeMessages: ChatMessage[] = [
      { id: 'user-a', role: 'user', text: 'alpha prompt', createdAt: '2026-12-01T10:00:00Z' },
      { id: 'user-b', role: 'user', text: 'beta prompt', createdAt: '2026-12-01T10:00:00Z' },
    ];
    const mock = setup('claude', undefined, [
      { seq: 10, createdAt: '2026-12-01T10:00:00Z', label: ' beta prompt ', filesChanged: ['beta.ts'] },
      { seq: 20, createdAt: '2026-12-01T10:00:00Z', label: 'alpha prompt', filesChanged: ['alpha.ts'] },
    ], undefined, sameTimeMessages);
    await waitFor(() => expect(mock.listCheckpoints).toHaveBeenCalled());
    const rewindButtons = await screen.findAllByRole('button', { name: /message options/i });
    expect(rewindButtons).toHaveLength(2);
    fireEvent.click(rewindButtons[0]);
    fireEvent.click(screen.getByRole('menuitem', { name: /rewind to here/i }));
    expect(screen.getByText('alpha.ts')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(rewindButtons[1]);
    fireEvent.click(screen.getByRole('menuitem', { name: /rewind to here/i }));
    expect(screen.getByText('beta.ts')).toBeInTheDocument();
  });

  it('does not attach an older checkpoint without a prompt label', async () => {
    const mock = setup('claude', undefined, [
      { seq: 10, createdAt: '2026-12-01T10:00:00Z', filesChanged: ['legacy.ts'] },
    ]);
    await waitFor(() => expect(mock.listCheckpoints).toHaveBeenCalled());
    const buttons = screen.queryAllByRole('button', { name: /message options/i });
    expect(buttons.length).toBeGreaterThan(0);
    for (const button of buttons) {
      fireEvent.click(button);
      expect(screen.queryByRole('menuitem', { name: /rewind to here/i })).not.toBeInTheDocument();
      fireEvent.keyDown(window, { key: 'Escape' });
    }
  });

  it('does not attach a checkpoint whose label does not match history text', async () => {
    const mock = setup('claude', undefined, [
      { seq: 10, createdAt: '2026-12-01T10:00:00Z', label: 'a different turn', filesChanged: ['wrong.ts'] },
    ]);
    await waitFor(() => expect(mock.listCheckpoints).toHaveBeenCalled());
    const buttons = screen.queryAllByRole('button', { name: /message options/i });
    expect(buttons.length).toBeGreaterThan(0);
    for (const button of buttons) {
      fireEvent.click(button);
      expect(screen.queryByRole('menuitem', { name: /rewind to here/i })).not.toBeInTheDocument();
      fireEvent.keyDown(window, { key: 'Escape' });
    }
  });

  it('shows the worktree branch in the chat header', async () => {
    const mock = setup('claude', undefined, undefined, 'helm/session-1');
    expect(screen.getByText('helm/session-1')).toBeInTheDocument();
    await waitFor(() => expect(mock.listCheckpoints).toHaveBeenCalled());
  });

  it('refreshes checkpoints after a turn completes', async () => {
    const mock = setup();
    await waitFor(() => expect(mock.listCheckpoints).toHaveBeenCalledTimes(1));
    await mock.emit({ seq: 30, timestamp: '2026-12-01T10:02:00Z', event: { type: 'turn_complete' } });
    await waitFor(() => expect(mock.listCheckpoints).toHaveBeenCalledTimes(2));
  });

  it('ignores stale checkpoint responses that settle after a newer refresh', async () => {
    const mock = setup();
    await waitFor(() => expect(mock.listCheckpoints).toHaveBeenCalledTimes(1));
    const responses: ((value: { checkpoints: CheckpointListItem[] }) => void)[] = [];
    mock.listCheckpoints.mockImplementation(() => new Promise((resolve) => responses.push(resolve)));
    await mock.emit({ seq: 30, timestamp: '2026-12-01T10:02:00Z', event: { type: 'turn_complete' } });
    await mock.emit({ seq: 31, timestamp: '2026-12-01T10:02:01Z', event: { type: 'turn_complete' } });
    await waitFor(() => expect(responses).toHaveLength(2));
    await act(async () => {
      responses[1]({ checkpoints: [
        { seq: 10, createdAt: '2026-12-01T10:00:00Z', label: 'first prompt', filesChanged: ['src/a.ts'] },
        { seq: 20, createdAt: '2026-12-01T10:01:00Z', label: 'second prompt', filesChanged: ['src/b.ts'] },
      ] });
      await Promise.resolve();
    });
    await act(async () => {
      responses[0]({ checkpoints: [] });
      await Promise.resolve();
    });
    const buttons = screen.getAllByRole('button', { name: /message options/i });
    expect(buttons).toHaveLength(2);
    fireEvent.click(buttons[0]);
    expect(screen.getByRole('menuitem', { name: /rewind to here/i })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.click(buttons[1]);
    expect(screen.getByRole('menuitem', { name: /rewind to here/i })).toBeInTheDocument();
  });

  it('rewinds a live-sent optimistic message after the turn checkpoint refresh', async () => {
    const checkpoint = { seq: 5, createdAt: '2026-12-01T10:00:00Z', filesChanged: ['live.ts'] };
    const mock = setup('claude', vi.fn().mockResolvedValue({
      restoredFiles: ['live.ts'], conversationRewound: true, prompt: 'live prompt', safetyRef: 'safety',
    }), [], undefined, [], [[ ], [checkpoint]]);
    await waitFor(() => expect(mock.listCheckpoints).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByPlaceholderText('Message agent...'), { target: { value: 'live prompt' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(mock.sendMessage).toHaveBeenCalledWith('session-1', 'live prompt'));
    await mock.emit({ seq: 5, timestamp: '2026-12-01T10:00:00Z', event: { type: 'user_message', text: 'live prompt' } });
    await mock.emit({ seq: 6, timestamp: '2026-12-01T10:00:01Z', event: { type: 'turn_complete' } });
    await waitFor(() => expect(mock.listCheckpoints).toHaveBeenCalledTimes(2));
    await waitFor(async () => {
      fireEvent.click(screen.getByRole('button', { name: /message options/i }));
      if (!screen.queryByText('1 file changed')) {
        fireEvent.keyDown(window, { key: 'Escape' });
        throw new Error('Checkpoint not attached yet');
      }
    });
    expect(screen.getByText('1 file changed')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('menuitem', { name: /rewind to here/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Rewind' }));
    await waitFor(() => expect(mock.rewindImpl).toHaveBeenCalledWith('session-1', 5));
    expect(screen.queryByText('live prompt')).not.toBeInTheDocument();
    expect(screen.getByRole('status').textContent).toMatch(/Rewound to turn 5/);
  });

  it('prunes approval summaries located after the rewound conversation point', async () => {
    const mock = setup();
    await screen.findAllByRole('button', { name: /message options/i });
    await mock.emit({ seq: 30, timestamp: '2026-12-01T10:02:00Z', event: {
      type: 'approval_requested', requestId: 'approval-1', action: 'write_file', details: 'Needs approval', tool: 'Write', sessionGrantable: true,
    } });
    await mock.emit({ seq: 31, timestamp: '2026-12-01T10:02:01Z', event: {
      type: 'mcp_request_resolved', requestId: 'approval-1', outcome: 'approved', scope: 'session',
    } });
    expect(screen.getByText('✓ Write allowed for session')).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: /message options/i })[1]);
    fireEvent.click(screen.getByRole('menuitem', { name: /rewind to here/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Rewind' }));
    await waitFor(() => expect(mock.rewindImpl).toHaveBeenCalledWith('session-1', 20));
    await waitFor(() => expect(screen.queryByText('✓ Write allowed for session')).not.toBeInTheDocument());
  });

  it('only offers checkpoints and confirms rewind, truncating conversation and restoring the prompt', async () => {
    const mock = setup();
    await waitFor(() => expect(mock.listCheckpoints).toHaveBeenCalledWith('session-1'));
    expect(await screen.findAllByRole('button', { name: /message options/i })).toHaveLength(2);

    fireEvent.click(screen.getAllByRole('button', { name: /message options/i })[0]);
    fireEvent.click(screen.getByRole('menuitem', { name: /rewind to here/i }));
    expect(screen.getByRole('dialog', { name: 'Rewind to this turn?' })).toBeInTheDocument();
    expect(screen.getByText('Conversation: rewound too')).toBeInTheDocument();
    expect(screen.getByText('src/a.ts')).toBeInTheDocument();
    expect(screen.getByText('README.md')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Rewind' }));

    await waitFor(() => expect(mock.rewindImpl).toHaveBeenCalledWith('session-1', 10));
    expect(screen.queryByText('second prompt')).not.toBeInTheDocument();
    expect(screen.queryByText('old answer')).not.toBeInTheDocument();
    expect(screen.getByText(/Rewound to turn 10 · 2 files restored/i)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByPlaceholderText('Message agent...')).toHaveValue('first prompt'));
  });

  it('shows a friendly busy message for a 409 and disables rewind while running', async () => {
    const rewind = vi.fn().mockRejectedValue(Object.assign(new Error('busy conflict'), { status: 409 }));
    const mock = setup('claude', rewind);
    await screen.findAllByRole('button', { name: /message options/i });
    await mock.emit({ seq: 1, timestamp: '2026-12-01T10:02:00Z', event: { type: 'status_change', status: 'running' } });
    fireEvent.click(screen.getAllByRole('button', { name: /message options/i })[0]);
    expect(screen.getByRole('menuitem', { name: /rewind to here/i })).toBeDisabled();
    await mock.emit({ seq: 2, timestamp: '2026-12-01T10:02:01Z', event: { type: 'status_change', status: 'idle' } });
    fireEvent.click(screen.getByRole('menuitem', { name: /rewind to here/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Rewind' }));
    expect(await screen.findByText(/Can't rewind while the agent is working/i)).toBeInTheDocument();
    expect(screen.queryByText('busy conflict')).not.toBeInTheDocument();
  });

  it('keeps HTTP rewind data authoritative when the stream event arrives before and after the response', async () => {
    let finishRewind!: (response: {
      restoredFiles: string[];
      conversationRewound: boolean;
      prompt: string;
      safetyRef: string;
    }) => void;
    const rewind = vi.fn(() => new Promise((resolve) => { finishRewind = resolve; }));
    const mock = setup('claude', rewind);
    await screen.findAllByRole('button', { name: /message options/i });
    fireEvent.click(screen.getAllByRole('button', { name: /message options/i })[0]);
    fireEvent.click(screen.getByRole('menuitem', { name: /rewind to here/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Rewind' }));
    await waitFor(() => expect(rewind).toHaveBeenCalled());

    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.click(screen.getByRole('dialog').parentElement!);
    expect(screen.getByRole('dialog', { name: 'Rewind to this turn?' })).toBeInTheDocument();

    await mock.emit({ seq: 30, timestamp: '2026-12-01T10:02:00Z', event: { type: 'rewound', seq: 10, conversationRewound: true } });
    expect(mock.listCheckpoints).toHaveBeenCalledTimes(1);
    finishRewind({
      restoredFiles: ['authoritative.ts'],
      conversationRewound: true,
      prompt: 'authoritative prompt',
      safetyRef: 'safety',
    });
    await waitFor(() => expect(screen.getByRole('status').textContent).toMatch(/1 file restored/));
    expect(screen.getByRole('status').textContent).toContain('Rewound to turn 10');
    await waitFor(() => expect(screen.getByPlaceholderText('Message agent...')).toHaveValue('authoritative prompt'));
    await mock.emit({ seq: 31, timestamp: '2026-12-01T10:02:01Z', event: { type: 'rewound', seq: 10, conversationRewound: true } });
    expect(screen.getByPlaceholderText('Message agent...')).toHaveValue('authoritative prompt');
    expect(mock.listCheckpoints).toHaveBeenCalledTimes(2);
  });

  it('closes the rewind dialog with Escape when idle', async () => {
    const mock = setup();
    await screen.findAllByRole('button', { name: /message options/i });
    fireEvent.click(screen.getAllByRole('button', { name: /message options/i })[0]);
    fireEvent.click(screen.getByRole('menuitem', { name: /rewind to here/i }));
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Rewind to this turn?' })).not.toBeInTheDocument();
    await waitFor(() => expect(mock.listCheckpoints).toHaveBeenCalled());
  });

  it('dismisses the rewind popover on outside click and Escape', async () => {
    const mock = setup();
    await screen.findAllByRole('button', { name: /message options/i });
    const button = screen.getAllByRole('button', { name: /message options/i })[0];
    fireEvent.click(button);
    expect(screen.getByRole('menu')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    fireEvent.click(button);
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    await waitFor(() => expect(mock.listCheckpoints).toHaveBeenCalled());
  });

  it('handles the rewound stream event without duplicating its inline marker', async () => {
    const mock = setup();
    await screen.findAllByRole('button', { name: /message options/i });
    await mock.emit({ seq: 30, timestamp: '2026-12-01T10:02:00Z', event: { type: 'rewound', seq: 10, conversationRewound: true } });
    expect(screen.queryByText('second prompt')).not.toBeInTheDocument();
    expect(screen.getAllByRole('status')).toHaveLength(1);
    expect(screen.getByRole('status').textContent).toMatch(/Rewound to turn 10/);
    await waitFor(() => expect(mock.listCheckpoints).toHaveBeenCalledTimes(2));
  });

  it('allows files-only rewind for non-Claude agents without truncating the conversation', async () => {
    const rewind = vi.fn().mockResolvedValue({
      restoredFiles: ['src/a.ts'], conversationRewound: false, prompt: 'first prompt', safetyRef: 'safety-ref',
    });
    const mock = setup('agy', rewind);
    await screen.findAllByRole('button', { name: /message options/i });
    fireEvent.click(screen.getAllByRole('button', { name: /message options/i })[0]);
    fireEvent.click(screen.getByRole('menuitem', { name: /rewind to here/i }));
    expect(screen.getByText('Files only — the conversation continues')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Rewind' }));
    await waitFor(() => expect(rewind).toHaveBeenCalled());
    expect(screen.getByText('second prompt')).toBeInTheDocument();
    expect(screen.getByRole('status').textContent).toMatch(/Files only · ↺ Rewound to turn 10/);
  });

  it('rewinds the same seq twice for files-only agents', async () => {
    const rewind = vi.fn().mockResolvedValue({
      restoredFiles: ['src/a.ts'], conversationRewound: false, prompt: 'first prompt', safetyRef: 'safety-ref',
    });
    setup('agy', rewind);
    await screen.findAllByRole('button', { name: /message options/i });
    for (let round = 1; round <= 2; round++) {
      fireEvent.click(screen.getAllByRole('button', { name: /message options/i })[0]);
      fireEvent.click(screen.getByRole('menuitem', { name: /rewind to here/i }));
      fireEvent.click(screen.getByRole('button', { name: 'Rewind' }));
      await waitFor(() => expect(rewind).toHaveBeenCalledTimes(round));
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Rewind to this turn?' })).not.toBeInTheDocument());
    }
  });

  it('keeps assistant text when user_message events burst synchronously', async () => {
    const mock = setup('claude', undefined, [], undefined, []);
    await waitFor(() => expect(mock.listCheckpoints).toHaveBeenCalled());
    await act(async () => {
      const ts = '2026-12-01T10:00:00Z';
      mock.emitSync({ seq: 1, timestamp: ts, event: { type: 'user_message', text: 'q1' } });
      mock.emitSync({ seq: 2, timestamp: ts, event: { type: 'text_delta', text: 'answer one' } });
      mock.emitSync({ seq: 3, timestamp: ts, event: { type: 'turn_complete' } });
      mock.emitSync({ seq: 4, timestamp: ts, event: { type: 'user_message', text: 'q2' } });
      await Promise.resolve();
    });
    expect(screen.getByText('answer one')).toBeInTheDocument();
    expect(screen.getByText('q2')).toBeInTheDocument();
  });
});
