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
    // Current engine is preselected, with the summary note.
    expect(screen.getByRole('radio', { name: /^Claude Code,/ })).toBeChecked();
    expect(screen.getByRole('radio', { name: 'Summary note' })).toBeChecked();
    expect(screen.getByRole('radio', { name: 'Quick carry-over' })).toBeDisabled();
    fireEvent.click(screen.getByRole('radio', { name: /^Antigravity,/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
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
    fireEvent.click(screen.getByRole('button', { name: 'Handoff…' }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await screen.findByText('Preparing handoff note…');
    emit({ type: 'handoff_failed', error: 'note too long' });
    expect(await screen.findByText('note too long')).toBeInTheDocument();
    expect(screen.queryByText('Preparing handoff note…')).not.toBeInTheDocument();
    // Quick carry-over is not available without a client handoff.
    expect(screen.queryByRole('button', { name: 'Use quick carry-over' })).not.toBeInTheDocument();
  });

  it('sends a trimmed next request with the summary note, and omits a blank one', async () => {
    const { client, handoffSession, emit } = mockClient();
    renderChat(client);
    await waitFor(() => expect(client.connectStream).toHaveBeenCalled());
    const submit = (text: string) => {
      fireEvent.click(screen.getByRole('button', { name: 'More options' }));
      fireEvent.click(screen.getByRole('button', { name: 'Handoff…' }));
      fireEvent.change(screen.getByLabelText('What to do next (optional)'), { target: { value: text } });
      fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    };
    submit('  add docs  ');
    await waitFor(() =>
      expect(handoffSession).toHaveBeenLastCalledWith('s1', { agent: 'claude', nextRequest: 'add docs' }),
    );
    emit({ type: 'handoff_failed', error: 'nope' });
    submit('   ');
    await waitFor(() => expect(handoffSession).toHaveBeenCalledTimes(2));
    expect(handoffSession).toHaveBeenLastCalledWith('s1', { agent: 'claude' });
  });

  it.each(['request error', 'handoff_failed event'])(
    'offers quick carry-over after a %s, keeping agent, model and next request',
    async (failure) => {
      const { client, handoffSession, emit } = mockClient();
      vi.mocked(client.listModels).mockResolvedValue({
        agent: 'codex',
        models: [{ value: 'm-pro', label: 'Model Pro', group: 'g' }],
      } as never);
      if (failure === 'request error') handoffSession.mockRejectedValue(new Error('broke'));
      const onHandoff = vi.fn().mockResolvedValue(undefined);
      renderChat(client, vi.fn(), { onHandoff });
      await waitFor(() => expect(client.connectStream).toHaveBeenCalled());

      fireEvent.click(screen.getByRole('button', { name: 'More options' }));
      fireEvent.click(screen.getByRole('button', { name: 'Handoff…' }));
      fireEvent.click(screen.getByRole('radio', { name: /^Codex,/ }));
      fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Model: Default' }));
      fireEvent.click(await screen.findByText('Model Pro'));
      fireEvent.change(screen.getByLabelText('What to do next (optional)'), { target: { value: 'ship it' } });
      fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
      if (failure !== 'request error') emit({ type: 'handoff_failed', error: 'broke' });

      const retry = await screen.findByRole('button', { name: 'Use quick carry-over' });
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(onHandoff).not.toHaveBeenCalled();
      fireEvent.click(retry);
      expect(screen.getByRole('radio', { name: /^Codex,/ })).toBeChecked();
      expect(screen.getByRole('radio', { name: 'Quick carry-over' })).toBeChecked();
      expect(await screen.findByRole('button', { name: 'Model: Model Pro' })).toBeInTheDocument();
      expect(screen.getByLabelText('What to do next (optional)')).toHaveValue('ship it');
      expect(onHandoff).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
      await waitFor(() => expect(onHandoff).toHaveBeenCalledTimes(1));
      expect(onHandoff.mock.calls[0][0]).toBe('codex');
      expect(onHandoff.mock.calls[0][2]).toBe('m-pro');
      expect(onHandoff.mock.calls[0][1].endsWith('ship it')).toBe(true);
    },
  );

  it.each([
    ['the error banner is cleared', { type: 'status_change', status: 'running' }],
    ['the handoff completes', { type: 'handoff_completed', newSessionId: 's2', notePath: '/v/h.md', agent: 'codex' }],
  ] as const)('forgets the failed attempt once %s', async (_name, event) => {
    const { client, handoffSession, emit } = mockClient();
    handoffSession.mockRejectedValue(new Error('broke'));
    renderChat(client, vi.fn(), { onHandoff: vi.fn() });
    await waitFor(() => expect(client.connectStream).toHaveBeenCalled());
    fireEvent.click(screen.getByRole('button', { name: 'More options' }));
    fireEvent.click(screen.getByRole('button', { name: 'Handoff…' }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await screen.findByRole('button', { name: 'Use quick carry-over' });
    emit(event);
    expect(screen.queryByRole('button', { name: 'Use quick carry-over' })).not.toBeInTheDocument();
    // The same message from another source must not bring the old attempt back.
    emit({ type: 'handoff_failed', error: 'broke' });
    expect(screen.getByText('broke')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Use quick carry-over' })).not.toBeInTheDocument();
  });

  it('does not offer quick carry-over for a failure this client did not start', async () => {
    const { client, emit } = mockClient();
    renderChat(client, vi.fn(), { onHandoff: vi.fn() });
    await waitFor(() => expect(client.connectStream).toHaveBeenCalled());
    emit({ type: 'handoff_failed', error: 'elsewhere' });
    expect(screen.getByText('elsewhere')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Use quick carry-over' })).not.toBeInTheDocument();
  });

  it('disables quick carry-over when there is nothing to carry', () => {
    const { client } = mockClient();
    renderChat(client, vi.fn(), { onHandoff: vi.fn(), initialMessages: [] });
    fireEvent.click(screen.getByRole('button', { name: 'More options' }));
    fireEvent.click(screen.getByRole('button', { name: 'Handoff…' }));
    expect(screen.getByRole('radio', { name: 'Summary note' })).toBeChecked();
    expect(screen.getByRole('radio', { name: 'Quick carry-over' })).toBeDisabled();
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
