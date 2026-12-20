import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import type { SequencedEvent, TurnInterruption } from '@shellgui/shared';
import type { ShellGuiClient, StreamHandlers } from '../src/api/client';
import { ChatScreen } from '../src/screens/ChatScreen';
import { reopenConversation } from '../src/reopenChat';
import type { ComposerDraft } from '../src/components/Composer';

function setup(opts: { initial?: TurnInterruption; onSessionLost?: (id?: string, getDraft?: () => ComposerDraft) => Promise<boolean>; sendOk?: boolean; initialDraft?: ComposerDraft } = {}) {
  let handlers: StreamHandlers | null = null;
  const sendMessage = vi.fn(async () => {
    if (opts.sendOk === false) throw new Error('offline');
    return { ok: true };
  });
  const client = {
    sendMessage,
    connectStream: vi.fn((_s: string, _n: number, h: StreamHandlers) => {
      handlers = h;
      h.onStatus?.('connected');
      return { close: vi.fn() };
    }),
  } as unknown as ShellGuiClient;
  render(
    <ChatScreen
      client={client}
      sessionId="s1"
      agent="claude"
      projectName="p"
      title="t"
      initialMessages={[]}
      initialInterrupted={opts.initial}
      initialDraft={opts.initialDraft}
      onSessionLost={opts.onSessionLost}
      onBack={() => {}}
    />,
  );
  const emit = (seq: number, event: SequencedEvent['event']) =>
    act(() => handlers?.onEvent({ seq, timestamp: '2026-12-20T10:00:00Z', event }));
  return { sendMessage, emit, lose: () => act(async () => { handlers?.onSessionLost?.(); }) };
}

const AT = '2026-12-20T10:00:00Z';

describe('interrupted notice', () => {
  it('shows the reason text for a streamed turn_interrupted event', () => {
    const m = setup();
    expect(screen.queryByTestId('interrupted-notice')).toBeNull();
    m.emit(1, { type: 'turn_interrupted', reason: 'process_exit', at: AT });
    expect(screen.getByText('Session interrupted')).toBeInTheDocument();
    expect(screen.getByText('The agent process stopped before finishing.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Resume' })).toBeInTheDocument();
  });

  it('shows the daemon restart text from the open response', () => {
    setup({ initial: { reason: 'daemon_restart', at: AT } });
    expect(screen.getByText('The daemon restarted before the agent finished.')).toBeInTheDocument();
  });

  it('Resume sends the continue message, keeps the draft and ignores double clicks', async () => {
    const m = setup({ initial: { reason: 'process_exit', at: AT } });
    const box = screen.getByRole('textbox') as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: 'my draft' } });
    const button = screen.getByRole('button', { name: 'Resume' });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(m.sendMessage).toHaveBeenCalledTimes(1));
    expect(m.sendMessage).toHaveBeenCalledWith('s1', 'Continue from where you left off.');
    expect(box.value).toBe('my draft');
    expect(screen.queryByTestId('interrupted-notice')).toBeNull();
  });

  it('comes back when sending fails', async () => {
    const m = setup({ initial: { reason: 'process_exit', at: AT }, sendOk: false });
    fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
    await waitFor(() => expect(m.sendMessage).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByTestId('interrupted-notice')).toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'Resume' })).not.toBeDisabled();
  });

  it('disappears when a new turn starts or the user sends something', async () => {
    const m = setup({ initial: { reason: 'process_exit', at: AT } });
    m.emit(1, { type: 'status_change', status: 'running' });
    expect(screen.queryByTestId('interrupted-notice')).toBeNull();
    m.emit(2, { type: 'turn_complete' });
    m.emit(3, { type: 'turn_interrupted', reason: 'process_exit', at: AT });
    expect(screen.getByTestId('interrupted-notice')).toBeInTheDocument();
    m.emit(4, { type: 'user_message', text: 'hi' });
    expect(screen.queryByTestId('interrupted-notice')).toBeNull();
    m.emit(5, { type: 'turn_interrupted', reason: 'process_exit', at: AT });
    const box = screen.getByRole('textbox');
    fireEvent.change(box, { target: { value: 'typed' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    fireEvent.click(screen.getByRole('button', { name: /send/i }));
    await waitFor(() => expect(m.sendMessage).toHaveBeenCalledWith('s1', 'typed'));
    expect(screen.queryByTestId('interrupted-notice')).toBeNull();
  });

  it('reopens the conversation when the session is lost, and falls back to the banner', async () => {
    const reopen = vi.fn().mockResolvedValue(true);
    const m = setup({ onSessionLost: reopen });
    m.emit(1, { type: 'session_started', sessionId: 'x', conversationId: 'conv-7' });
    await m.lose();
    expect(reopen).toHaveBeenCalledWith('conv-7', expect.any(Function));
    expect(screen.queryByText(/Daemon restarted/)).toBeNull();
  });

  it('shows the banner when reopening fails', async () => {
    const m = setup({ onSessionLost: vi.fn().mockResolvedValue(false) });
    await m.lose();
    await waitFor(() => expect(screen.getByText(/Daemon restarted/)).toBeInTheDocument());
  });
});

describe('draft across a session reopen', () => {
  it('hands the unsent text and images to the reopen callback', async () => {
    const reopen = vi.fn().mockResolvedValue(true);
    const m = setup({ onSessionLost: reopen });
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'half typed' } });
    await m.lose();
    const getDraft = reopen.mock.calls[0][1] as () => ComposerDraft;
    expect(getDraft()).toEqual({ text: 'half typed', images: [] });
    // Typing while the reopen retries must still be picked up when the screen is replaced.
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'half typed more' } });
    expect(getDraft().text).toBe('half typed more');
  });

  it('restores an initial draft, and starts empty without one', () => {
    const img = { name: 'a.png', mimeType: 'image/png', dataBase64: 'AAAA' };
    setup({ initialDraft: { text: 'kept', images: [img] } });
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('kept');
  });

  it('does not invent a draft for another chat', () => {
    setup();
    expect((screen.getByRole('textbox') as HTMLTextAreaElement).value).toBe('');
  });
});

describe('reopenConversation', () => {
  const chat = { agent: 'claude' as const, cwd: '/p', conversationId: 'c1' };
  it('retries while the daemon is down, then returns the session', async () => {
    const getConversation = vi.fn().mockResolvedValue([]);
    const createSession = vi
      .fn()
      .mockRejectedValueOnce(new Error('down'))
      .mockRejectedValueOnce(new Error('down'))
      .mockResolvedValue({ sessionId: 'new', interrupted: { reason: 'daemon_restart', at: AT } });
    const sleep = vi.fn().mockResolvedValue(undefined);
    const res = await reopenConversation(
      { getConversation, createSession } as unknown as ShellGuiClient,
      chat,
      { sleep },
    );
    expect(res?.session.sessionId).toBe('new');
    expect(res?.session.interrupted?.reason).toBe('daemon_restart');
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it('gives up after the attempts and stops when cancelled', async () => {
    const client = {
      getConversation: vi.fn().mockRejectedValue(new Error('down')),
      createSession: vi.fn().mockRejectedValue(new Error('down')),
    } as unknown as ShellGuiClient;
    const sleep = vi.fn().mockResolvedValue(undefined);
    expect(await reopenConversation(client, chat, { attempts: 3, sleep })).toBeNull();
    expect(client.createSession).toHaveBeenCalledTimes(3);
    expect(await reopenConversation(client, chat, { isCancelled: () => true, sleep })).toBeNull();
    expect(client.createSession).toHaveBeenCalledTimes(3);
  });
});
