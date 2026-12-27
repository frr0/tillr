import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import type { SideAgentInfo, StreamEventPayload, ImageAttachment } from '@tillr/shared';
import type { TillrClient, StreamHandlers } from '../src/api/client';
import { ChatScreen } from '../src/screens/ChatScreen';
import { SideAgentCard, applySideEvent, initSideState, toggleSide, type SideEntry } from '../src/components/SideAgentCard';

const info = (over: Partial<SideAgentInfo> = {}): SideAgentInfo => ({
  id: 's1', sessionId: 'sess-1', agent: 'claude', text: 'also check the login', status: 'running',
  startedAt: '2026-12-26T10:00:00.000Z', output: '', isolated: true, ...over,
});

const AT = '2026-12-26T10:00:00.000Z';

function setup(props: Partial<React.ComponentProps<typeof ChatScreen>> = {}) {
  let handlers: StreamHandlers | null = null;
  let seq = 0;
  const mocks = {
    sendMessage: vi.fn().mockResolvedValue({ ok: true }),
    enqueueMessage: vi.fn().mockResolvedValue({ queued: true, queue: [{ id: 'q-9', text: 'urgent', createdAt: AT }] }),
    removeQueuedMessage: vi.fn().mockResolvedValue({ removed: true, queue: [] }),
    interruptAndSend: vi.fn().mockResolvedValue({ sent: true, queue: [] }),
    sendSide: vi.fn().mockResolvedValue({ outcome: 'started', side: info(), queue: [] }),
    cancelSide: vi.fn().mockResolvedValue({ cancelled: true }),
    cancelTurn: vi.fn().mockResolvedValue({ cancelled: true }),
    sideDiff: vi.fn().mockResolvedValue({ diff: 'diff --git a/x b/x' }),
    discardSideWorktree: vi.fn().mockResolvedValue({ discarded: true }),
  };
  const client = {
    ...mocks,
    connectStream: vi.fn((_sid: string, _since: number, h: StreamHandlers) => {
      handlers = h;
      return { close: vi.fn() };
    }),
  } as unknown as TillrClient;
  const view = render(
    <ChatScreen client={client} sessionId="sess-1" agent="claude" projectName="p" title="t" initialMessages={[]} onBack={() => {}} {...props} />,
  );
  const emit = (event: StreamEventPayload) => act(() => handlers?.onEvent({ seq: ++seq, timestamp: AT, event }));
  return { ...mocks, client, view, emit, run: () => emit({ type: 'status_change', status: 'running' }) };
}

const header = () => screen.getByRole('button', { name: /^Parallel message,/ });
const toggle = () => fireEvent.click(header());
const type = (value: string) => fireEvent.change(screen.getByRole('textbox'), { target: { value } });
const sendNow = () => fireEvent.click(screen.getByRole('button', { name: 'Send now' }));
const stopAndSend = () => {
  fireEvent.click(screen.getByRole('button', { name: 'More send options' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Stop & send' }));
};
const queued = (emit: (e: StreamEventPayload) => void, images?: ImageAttachment[]) =>
  emit({ type: 'queue_updated', queue: [{ id: 'q-1', text: 'urgent', images, createdAt: AT }] });

afterEach(() => vi.useRealTimers());

describe('composer while a turn runs', () => {
  it('keeps the idle composer unchanged', () => {
    setup();
    type('hello');
    expect(screen.getByRole('button', { name: 'Send' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Send now' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'More send options' })).not.toBeInTheDocument();
  });

  it('sends to a parallel agent without cancelling the main turn, only once', async () => {
    const t = setup();
    t.run();
    type('also check the login');
    expect(screen.getByRole('button', { name: 'Queue message' })).toBeInTheDocument();
    const button = screen.getByRole('button', { name: 'Send now' });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(screen.getByTestId('side-card')).toBeInTheDocument());
    expect(t.sendSide).toHaveBeenCalledTimes(1);
    expect(t.sendSide).toHaveBeenCalledWith('sess-1', 'also check the login', undefined);
    expect(t.interruptAndSend).not.toHaveBeenCalled();
    expect(t.cancelTurn).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument();
    expect(screen.getByTestId('thinking-spinner')).toBeInTheDocument();
  });

  it('uses Send now for Ctrl+Enter', () => {
    const t = setup();
    t.run();
    type('quick');
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter', ctrlKey: true });
    expect(t.sendSide).toHaveBeenCalledWith('sess-1', 'quick', undefined);
    expect(t.interruptAndSend).not.toHaveBeenCalled();
  });

  it('interrupts only through Stop & send', () => {
    const t = setup();
    t.run();
    type('change of plan');
    stopAndSend();
    expect(t.interruptAndSend).toHaveBeenCalledWith('sess-1', 'change of plan', undefined);
    expect(t.sendSide).not.toHaveBeenCalled();
  });

  it('shows the reason when queued', async () => {
    const t = setup();
    t.sendSide.mockResolvedValue({ outcome: 'queued', reason: 'Already running 3 parallel messages', queue: [{ id: 'q-1', text: 'x', createdAt: AT }] });
    t.run();
    type('x');
    sendNow();
    await waitFor(() => expect(screen.getByText('Added to the queue: Already running 3 parallel messages')).toBeInTheDocument());
    expect(screen.getByText(/Queued \(1\)/)).toBeInTheDocument();
    expect(screen.queryByTestId('side-card')).not.toBeInTheDocument();
  });

  it('treats "sent" as a normal message', async () => {
    const t = setup();
    t.sendSide.mockResolvedValue({ outcome: 'sent', queue: [] });
    t.run();
    type('late');
    sendNow();
    await act(async () => {});
    t.emit({ type: 'user_message', text: 'late' });
    expect(screen.getByText('late')).toBeInTheDocument();
    expect(screen.queryByTestId('side-card')).not.toBeInTheDocument();
  });

  it('restores draft and images when the request fails', async () => {
    const image = { name: 'a.png', mimeType: 'image/png', dataBase64: 'AAAA' };
    const t = setup({ initialDraft: { text: 'look', images: [image] } });
    t.sendSide.mockRejectedValue(new Error('boom'));
    t.run();
    sendNow();
    expect(screen.queryByAltText('a.png')).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByText('boom')).toBeInTheDocument());
    expect(screen.getByRole('textbox')).toHaveValue('look');
    expect(screen.getByAltText('a.png')).toBeInTheDocument();
  });

  it('explains an older daemon and does not interrupt', async () => {
    const t = setup();
    t.sendSide.mockRejectedValue(Object.assign(new Error('Not Found'), { status: 404 }));
    t.run();
    type('keep me');
    sendNow();
    await waitFor(() => expect(screen.getByText(/does not support Send now yet/)).toBeInTheDocument());
    expect(screen.getByRole('textbox')).toHaveValue('keep me');
    expect(t.interruptAndSend).not.toHaveBeenCalled();
  });
});

describe('queued message actions', () => {
  it('removes the item first and sends it once', async () => {
    const t = setup();
    t.run();
    queued(t.emit);
    const button = screen.getByRole('button', { name: 'Send now' });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(t.sendSide).toHaveBeenCalledWith('sess-1', 'urgent', undefined));
    expect(t.removeQueuedMessage).toHaveBeenCalledTimes(1);
    expect(t.sendSide).toHaveBeenCalledTimes(1);
    expect(t.removeQueuedMessage.mock.invocationCallOrder[0]).toBeLessThan(t.sendSide.mock.invocationCallOrder[0]);
    expect(t.enqueueMessage).not.toHaveBeenCalled();
  });

  it('does not send an item that is already gone', async () => {
    const t = setup();
    t.removeQueuedMessage.mockResolvedValue({ removed: false, queue: [] });
    t.run();
    queued(t.emit);
    sendNow();
    await act(async () => {});
    expect(t.sendSide).not.toHaveBeenCalled();
    expect(t.enqueueMessage).not.toHaveBeenCalled();
  });

  it('puts the item back when sending fails', async () => {
    const image = { name: 'a.png', mimeType: 'image/png', dataBase64: 'AAAA' };
    const t = setup();
    t.sendSide.mockRejectedValue(new Error('boom'));
    t.run();
    queued(t.emit, [image]);
    sendNow();
    await waitFor(() => expect(t.enqueueMessage).toHaveBeenCalledWith('sess-1', 'urgent', [image]));
    await waitFor(() => expect(screen.getByText(/Queued \(1\)/)).toBeInTheDocument());
  });

  it('restores the composer if putting it back fails too', async () => {
    const t = setup();
    t.sendSide.mockRejectedValue(new Error('boom'));
    t.enqueueMessage.mockRejectedValue(new Error('offline'));
    t.run();
    queued(t.emit);
    sendNow();
    await waitFor(() => expect(screen.getByRole('textbox')).toHaveValue('urgent'));
  });

  it('offers Stop & send on a queued item', async () => {
    const t = setup();
    t.run();
    queued(t.emit);
    stopAndSend();
    await waitFor(() => expect(t.interruptAndSend).toHaveBeenCalledWith('sess-1', 'urgent', undefined));
    expect(t.removeQueuedMessage).toHaveBeenCalledWith('sess-1', 'q-1');
  });
});

describe('side cards in the chat', () => {
  it('streams without touching the main turn state', () => {
    const t = setup();
    t.emit({ type: 'side_started', side: info() });
    t.emit({ type: 'side_progress', id: 's1', output: 'Looking at **auth.ts**' });
    expect(screen.getByText('auth.ts').tagName).toBe('STRONG');
    expect(screen.queryByTestId('thinking-spinner')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Stop' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Stop parallel message' }));
    expect(t.cancelSide).toHaveBeenCalledWith('sess-1', 's1');
    expect(t.cancelTurn).not.toHaveBeenCalled();
  });

  it('restores cards from sideAgents without duplicating replayed ones', () => {
    const t = setup({ initialSideAgents: [info({ status: 'done', output: 'final answer', endedAt: AT })] });
    t.emit({ type: 'side_started', side: info() });
    t.emit({ type: 'side_progress', id: 's1', output: 'stale' });
    t.emit({ type: 'side_finished', side: info({ status: 'done', output: 'final answer', endedAt: AT }) });
    expect(screen.getAllByTestId('side-card')).toHaveLength(1);
    expect(screen.getByTestId('side-card')).toHaveAttribute('data-phase', 'done');
    expect(header()).toHaveAttribute('aria-expanded', 'false');
    toggle();
    expect(screen.getByText('final answer')).toBeInTheDocument();
  });

  it('keeps a manual expand across replayed events, new messages and a lost session', () => {
    const t = setup({ initialSideAgents: [info({ status: 'done', output: 'final answer', endedAt: AT })] });
    const connect = vi.mocked((t.client as TillrClient).connectStream);
    const lost = () => act(() => connect.mock.calls[0][2].onSessionLost?.());
    toggle();
    t.emit({ type: 'side_started', side: info() });
    t.emit({ type: 'side_finished', side: info({ status: 'done', output: 'final answer', endedAt: AT }) });
    t.emit({ type: 'user_message', text: 'next' });
    lost();
    expect(header()).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('final answer')).toBeInTheDocument();
  });

  it('expands while running and collapses when the agent finishes', () => {
    const t = setup();
    t.emit({ type: 'side_started', side: info() });
    expect(header()).toHaveAttribute('aria-expanded', 'true');
    t.emit({ type: 'side_finished', side: info({ status: 'done', output: 'final answer', endedAt: AT }) });
    expect(header()).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('final answer')).not.toBeInTheDocument();
  });

  it('handles progress and finish arriving before the start event', () => {
    let state = applySideEvent(initSideState(), { type: 'side_progress', id: 's1', output: 'early' }, 0);
    expect(state.entries).toHaveLength(0);
    state = applySideEvent(state, { type: 'side_started', side: info() }, 2);
    expect(state.entries[0]).toMatchObject({ output: 'early', afterMessageCount: 2 });
    const done = applySideEvent(initSideState(), { type: 'side_finished', side: info({ status: 'done' }) }, 0);
    expect(applySideEvent(done, { type: 'side_started', side: info() }, 0)).toBe(done);
  });
});

describe('SideAgentCard', () => {
  const entry = (over: Partial<SideEntry> = {}): SideEntry => ({
    ...info({ status: 'done', endedAt: '2026-12-26T10:00:08.000Z', branch: 'helm/side-s1', filesChanged: 2 }),
    discarded: false, afterMessageCount: 0, ...over,
  });
  const client = () => ({
    cancelSide: vi.fn().mockResolvedValue({ cancelled: true }),
    sideDiff: vi.fn().mockResolvedValue({ diff: 'diff --git a/x b/x' }),
    discardSideWorktree: vi.fn().mockResolvedValue({ discarded: true }),
  });

  it('shows elapsed time, branch and files with diff and discard', async () => {
    const c = client();
    const onDiscarded = vi.fn();
    render(<SideAgentCard entry={entry()} sessionId="sess-1" client={c} onDiscarded={onDiscarded} />);
    expect(header()).toHaveAccessibleName(/done, 00:08, 2 files/);
    expect(screen.getByText('00:08')).toBeInTheDocument();
    expect(screen.getByText('· 2 files')).toBeInTheDocument();
    toggle();
    expect(screen.getByText('2 files changed · helm/side-s1')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'View diff' }));
    await waitFor(() => expect(screen.getByText('diff --git a/x b/x')).toBeInTheDocument());
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Discard worktree' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Discard worktree' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(onDiscarded).toHaveBeenCalledWith('s1'));
    expect(c.discardSideWorktree).toHaveBeenCalledWith('sess-1', 's1');
  });

  it('shows the error of a failed agent and no file actions without changes', () => {
    render(<SideAgentCard entry={entry({ status: 'failed', error: 'quota', filesChanged: 0, branch: undefined })} sessionId="sess-1" client={client()} />);
    expect(header()).toHaveAccessibleName(/failed, 00:08, quota/);
    expect(screen.getByText('· quota')).toBeInTheDocument();
    toggle();
    expect(screen.getByText('quota')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'View diff' })).not.toBeInTheDocument();
  });

  const running = () => entry({ status: 'running', endedAt: undefined, output: 'working on it' });
  const card = (e: SideEntry, c = client(), onToggle?: React.ComponentProps<typeof SideAgentCard>['onToggle']) => (
    <SideAgentCard entry={e} sessionId="sess-1" client={c} onToggle={onToggle} />
  );
  const expanded = () => header().getAttribute('aria-expanded');

  it.each(['done', 'failed', 'cancelled'] as const)('collapses once when it settles as %s', (status) => {
    const view = render(card(running()));
    expect(expanded()).toBe('true');
    view.rerender(card(entry({ status })));
    expect(expanded()).toBe('false');
    expect(header()).toHaveAccessibleName(new RegExp(status));
    toggle();
    view.rerender(card(entry({ status })));
    expect(expanded()).toBe('true');
  });

  it('shows a cancelled snippet when collapsed', () => {
    render(card(entry({ status: 'cancelled' })));
    expect(screen.getByText('· Cancelled')).toBeInTheDocument();
  });

  it('keeps a card collapsed by hand while running collapsed', () => {
    const view = render(card(running()));
    toggle();
    expect(screen.queryByText('working on it')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Stop parallel message' })).not.toBeInTheDocument();
    view.rerender(card({ ...running(), output: 'more' }));
    expect(expanded()).toBe('false');
    view.rerender(card(entry()));
    expect(expanded()).toBe('false');
  });

  it('still collapses on settle after being reopened while running', () => {
    const view = render(card(running()));
    toggle();
    toggle();
    view.rerender(card(entry()));
    expect(expanded()).toBe('false');
  });

  it('keeps the manual choice when remounted', () => {
    let state = initSideState([info({ status: 'done', endedAt: AT })]);
    const onToggle = (id: string, toggled: NonNullable<SideEntry['toggled']>) => { state = toggleSide(state, id, toggled); };
    const first = render(card(state.entries[0], client(), onToggle));
    toggle();
    first.unmount();
    render(card(state.entries[0], client(), onToggle));
    expect(expanded()).toBe('true');
  });

  it('keeps an action error visible after collapsing', async () => {
    const c = client();
    c.cancelSide.mockRejectedValue(new Error('cannot stop'));
    const view = render(card(running(), c));
    fireEvent.click(screen.getByRole('button', { name: 'Stop parallel message' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('cannot stop'));
    view.rerender(card(entry(), c));
    expect(expanded()).toBe('false');
    expect(screen.getByRole('alert')).toHaveTextContent('cannot stop');
  });
});
