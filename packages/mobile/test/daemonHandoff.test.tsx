import { describe, it, expect, vi } from 'vitest';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import type { ChatMessage, SequencedEvent, StreamEventPayload } from '@tillr/shared';
import { TillrClient } from '../src/api/client';
import { ChatScreen } from '../src/screens/ChatScreen';
import { HandoffSettingsCard } from '../src/components/HandoffSettingsCard';
import { handoffSuggestionText } from '../src/handoff';

const msg = (role: 'user' | 'assistant', text: string): ChatMessage => ({
  id: `${role}-${text.length}`,
  role,
  text,
  createdAt: '2026-12-16T09:00:00Z',
});

function mockClient() {
  let handlers: { onEvent: (e: SequencedEvent) => void; onStatus?: (s: string) => void } | null = null;
  let seq = 0;
  const handoffSession = vi.fn().mockResolvedValue({ status: 'started' });
  const client = {
    sendMessage: vi.fn().mockResolvedValue({ ok: true }),
    cancelTurn: vi.fn(),
    handoffSession,
    listModels: vi.fn().mockResolvedValue({ agent: 'claude', models: [] }),
    connectStream: vi.fn((_s: string, _n: number, h: NonNullable<typeof handlers>) => {
      handlers = h;
      h.onStatus?.('connected');
      return { close: vi.fn() };
    }),
  } as unknown as TillrClient;
  const emit = (event: StreamEventPayload) =>
    act(() => handlers?.onEvent({ seq: ++seq, timestamp: '2026-12-22T10:00:00Z', event }));
  return { client, handoffSession, emit };
}

function renderChat(
  client: TillrClient,
  onHandoffCompleted = vi.fn(),
  extra: Record<string, unknown> = {},
) {
  render(
    <ChatScreen
      client={client}
      sessionId="s1"
      agent="claude"
      cwd="/p"
      projectName="proj"
      title="t"
      initialMessages={[msg('user', 'hi'), msg('assistant', 'hello')]}
      onBack={() => {}}
      onHandoffCompleted={onHandoffCompleted}
      {...extra}
    />,
  );
  return onHandoffCompleted;
}

describe('daemon handoff', () => {
  it('formats the suggestion text', () => {
    expect(handoffSuggestionText('context', 81.6)).toBe('Context 82% — continue in a fresh chat?');
    expect(handoffSuggestionText('agent')).toBe('The agent proposes handing off to a fresh chat.');
  });

  it('shows the banner on handoff_suggested and can dismiss it', async () => {
    const { client, emit } = mockClient();
    renderChat(client);
    await waitFor(() => expect(client.connectStream).toHaveBeenCalled());
    emit({ type: 'handoff_suggested', reason: 'context', contextPct: 80 });
    expect(screen.getByText('Context 80% — continue in a fresh chat?')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText(/continue in a fresh chat/)).not.toBeInTheDocument();
  });

  it('confirms with the chosen agent, stays busy, then switches on handoff_completed', async () => {
    const { client, handoffSession, emit } = mockClient();
    const onCompleted = renderChat(client, vi.fn(), { initialEffort: 'high' });
    await waitFor(() => expect(client.connectStream).toHaveBeenCalled());
    emit({ type: 'handoff_suggested', reason: 'agent' });
    fireEvent.click(screen.getByRole('button', { name: 'Continue in new chat' }));
    // Current engine is preselected on the model step; go back and pick another one.
    expect(screen.getByRole('heading', { name: 'Continue with Claude Code' })).toBeInTheDocument();
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Back' }));
    fireEvent.click(screen.getByRole('button', { name: /^Antigravity,/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue with Antigravity' }));
    await waitFor(() =>
      expect(handoffSession).toHaveBeenCalledWith('s1', { agent: 'agy', effort: 'high' }),
    );
    expect(await screen.findByText('Preparing handoff note…')).toBeInTheDocument();
    expect(onCompleted).not.toHaveBeenCalled();

    emit({
      type: 'handoff_completed',
      newSessionId: 's2',
      notePath: '/vault/Progetti/proj/handoff.md',
      agent: 'codex',
      model: 'gpt-x',
    });
    expect(onCompleted).toHaveBeenCalledWith({
      newSessionId: 's2',
      notePath: '/vault/Progetti/proj/handoff.md',
      agent: 'codex',
      model: 'gpt-x',
      billingMode: undefined,
    });
  });

  it('does not switch on an unsolicited handoff_completed; offers an Open button instead', async () => {
    const { client, emit } = mockClient();
    const onCompleted = renderChat(client);
    await waitFor(() => expect(client.connectStream).toHaveBeenCalled());
    emit({ type: 'handoff_completed', newSessionId: 's9', notePath: '/v/handoff.md', agent: 'opencode', model: 'm1' });
    expect(onCompleted).not.toHaveBeenCalled();
    expect(screen.getByText('Continued in a new chat')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    expect(onCompleted).toHaveBeenCalledWith(
      expect.objectContaining({ newSessionId: 's9', notePath: '/v/handoff.md', agent: 'opencode', model: 'm1' }),
    );
  });

  it('shows the error and clears busy on handoff_failed', async () => {
    const { client, emit } = mockClient();
    renderChat(client);
    await waitFor(() => expect(client.connectStream).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: 'More options' }));
    fireEvent.click(screen.getByRole('button', { name: 'New chat with handoff' }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue with Claude Code' }));
    await screen.findByText('Preparing handoff note…');
    emit({ type: 'handoff_failed', error: 'note too long' });
    expect(await screen.findByText('note too long')).toBeInTheDocument();
    expect(screen.queryByText('Preparing handoff note…')).not.toBeInTheDocument();
  });

  it('shows the saved-note notice passed by the app', () => {
    const { client } = mockClient();
    renderChat(client, vi.fn(), { initialNotice: 'Handoff note saved to /v/handoff.md' });
    expect(screen.getByText('Handoff note saved to /v/handoff.md')).toBeInTheDocument();
  });
});

describe('HandoffSettingsCard', () => {
  it('loads the config and saves mode and threshold through PUT', async () => {
    const cfg = { mode: 'ask', thresholdPct: 70, vaultPath: '/vault' } as const;
    const getHandoffConfig = vi.fn().mockResolvedValue(cfg);
    const putHandoffConfig = vi
      .fn()
      .mockImplementation(async (patch) => ({ ...cfg, ...patch }));
    const client = { getHandoffConfig, putHandoffConfig } as unknown as TillrClient;
    render(<HandoffSettingsCard config={null} client={client} />);
    expect(await screen.findByTestId('handoff-vault-path')).toHaveTextContent('/vault');
    expect(screen.getByTestId('handoff-settings-card').className).not.toMatch(/(?:^|\s)bg-surface(?:\s|$)/);
    expect(screen.getByLabelText('Context threshold (%)')).toHaveValue(70);
    const saveBtn = screen.getByRole('button', { name: 'Save' });
    expect(saveBtn.className).toContain('rounded-full');
    expect(saveBtn.className).not.toMatch(/rounded-(box|card)/);

    fireEvent.click(screen.getByRole('radio', { name: 'Auto' }));
    await waitFor(() => expect(putHandoffConfig).toHaveBeenCalledWith({ mode: 'auto' }));
    fireEvent.change(screen.getByLabelText('Context threshold (%)'), { target: { value: '85' } });
    fireEvent.click(saveBtn);
    await waitFor(() => expect(putHandoffConfig).toHaveBeenCalledWith({ thresholdPct: 85 }));
  });
});

describe('TillrClient handoff endpoints', () => {
  it('calls the handoff and config routes', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
    const client = new TillrClient(
      { host: '100.64.0.12', port: 7890, token: 'tok' },
      { fetchImpl: fetchMock as unknown as typeof fetch },
    );
    await client.handoffSession('s1', { agent: 'agy' });
    await client.getHandoffConfig();
    await client.putHandoffConfig({ mode: 'off' });
    const base = 'http://100.64.0.12:7890';
    expect(fetchMock.mock.calls.map((c) => [c[0], c[1].method])).toEqual([
      [`${base}/api/sessions/s1/handoff`, 'POST'],
      [`${base}/api/handoff/config`, undefined],
      [`${base}/api/handoff/config`, 'PUT'],
    ]);
    expect(fetchMock.mock.calls[0][1].body).toBe(JSON.stringify({ agent: 'agy' }));
  });
});
