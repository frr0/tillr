import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import type { ChatMessage, SequencedEvent } from '@shellgui/shared';
import type { ShellGuiClient, StreamHandlers } from '../src/api/client';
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
}), checkpointItems = [
  { seq: 10, createdAt: '2026-12-01T10:00:00Z', filesChanged: ['src/a.ts', 'README.md'] },
  { seq: 20, createdAt: '2026-12-01T10:01:00Z', filesChanged: ['src/b.ts'] },
], worktreeBranch?: string) {
  let handlers: StreamHandlers | null = null;
  const listCheckpoints = vi.fn().mockResolvedValue({ checkpoints: checkpointItems });
  const client = {
    listCheckpoints,
    rewindSession: rewindImpl,
    connectStream: vi.fn((_id: string, _seq: number, streamHandlers: StreamHandlers) => {
      handlers = streamHandlers;
      streamHandlers.onStatus?.('connected');
      return { close: vi.fn() };
    }),
    sendMessage: vi.fn().mockResolvedValue({ ok: true }),
    cancelTurn: vi.fn().mockResolvedValue({ cancelled: true }),
  } as unknown as ShellGuiClient;
  const view = render(
    <ChatScreen
      client={client}
      sessionId="session-1"
      agent={agent}
      projectName="shellgui"
      title="Test chat"
      worktreeBranch={worktreeBranch}
      initialMessages={initialMessages}
      onBack={() => {}}
    />,
  );
  const emit = async (event: SequencedEvent) => act(async () => {
    handlers?.onEvent(event);
    await Promise.resolve();
  });
  return { ...view, client, listCheckpoints, rewindImpl, emit };
}

describe('checkpoint rewind UI', () => {
  it('hides rewind controls when the workspace has no checkpoints', async () => {
    const mock = setup('claude', undefined, []);
    await waitFor(() => expect(mock.listCheckpoints).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: /rewind options/i })).not.toBeInTheDocument();
  });

  it('matches checkpoints to historical prompts by timestamp when earlier turns have no checkpoint', async () => {
    const mock = setup('claude', undefined, [
      { seq: 20, createdAt: '2026-12-01T10:01:00Z', filesChanged: ['src/b.ts'] },
    ]);
    await screen.findByRole('button', { name: /rewind options/i });
    const rewindButton = screen.getByRole('button', { name: /rewind options/i });
    expect(rewindButton.closest('.flex.justify-end')?.textContent).toContain('second prompt');
    expect(rewindButton.closest('.flex.justify-end')?.textContent).not.toContain('first prompt');
    fireEvent.click(rewindButton);
    fireEvent.click(screen.getByRole('menuitem', { name: /rewind to here/i }));
    expect(screen.getByText('src/b.ts')).toBeInTheDocument();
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

  it('only offers checkpoints and confirms rewind, truncating conversation and restoring the prompt', async () => {
    const mock = setup();
    await waitFor(() => expect(mock.listCheckpoints).toHaveBeenCalledWith('session-1'));
    expect(await screen.findAllByRole('button', { name: /rewind options/i })).toHaveLength(2);

    fireEvent.click(screen.getAllByRole('button', { name: /rewind options/i })[0]);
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
    await screen.findAllByRole('button', { name: /rewind options/i });
    await mock.emit({ seq: 1, timestamp: '2026-12-01T10:02:00Z', event: { type: 'status_change', status: 'running' } });
    fireEvent.click(screen.getAllByRole('button', { name: /rewind options/i })[0]);
    expect(screen.getByRole('menuitem', { name: /rewind to here/i })).toBeDisabled();
    await mock.emit({ seq: 2, timestamp: '2026-12-01T10:02:01Z', event: { type: 'status_change', status: 'idle' } });
    fireEvent.click(screen.getByRole('menuitem', { name: /rewind to here/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Rewind' }));
    expect(await screen.findByText(/Can't rewind while the agent is working/i)).toBeInTheDocument();
    expect(screen.queryByText('busy conflict')).not.toBeInTheDocument();
  });

  it('handles the rewound stream event without duplicating its inline marker', async () => {
    const mock = setup();
    await screen.findAllByRole('button', { name: /rewind options/i });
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
    await screen.findAllByRole('button', { name: /rewind options/i });
    fireEvent.click(screen.getAllByRole('button', { name: /rewind options/i })[0]);
    fireEvent.click(screen.getByRole('menuitem', { name: /rewind to here/i }));
    expect(screen.getByText('Files only — the conversation continues')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Rewind' }));
    await waitFor(() => expect(rewind).toHaveBeenCalled());
    expect(screen.getByText('second prompt')).toBeInTheDocument();
    expect(screen.getByRole('status').textContent).toMatch(/Files only · ↺ Rewound to turn 10/);
  });
});
