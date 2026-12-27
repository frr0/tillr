import { describe, it, expect, vi } from 'vitest';
import { act, render, screen, fireEvent, within } from '@testing-library/react';
import type { AgentType, EffortLevel } from '@tillr/shared';
import type { StreamHandlers, TillrClient } from '../src/api/client';
import { ChatSettingsBar } from '../src/components/ChatSettingsBar';
import { ChatScreen } from '../src/screens/ChatScreen';
import { NewChatPage } from '../src/screens/NewChatPage';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const saved = (effort?: EffortLevel, effortPending = false) => ({
  chrome: false,
  disableSkills: false,
  safeMode: false,
  ...(effort ? { effort } : {}),
  ...(effortPending ? { effortPending } : {}),
});

const flush = () => act(async () => {});

type BarProps = Partial<Parameters<typeof ChatSettingsBar>[0]>;

function setup(props: BarProps = {}, efforts?: EffortLevel[]) {
  const listModels = vi.fn().mockResolvedValue({
    agent: 'claude',
    models: [{ value: 'opus', label: 'Opus', group: 'Models', efforts }],
  });
  const updateSession = vi.fn();
  const onError = vi.fn();
  const client = { listModels, updateSession } as unknown as TillrClient;
  const ui = (extra: BarProps = {}) => (
    <ChatSettingsBar
      client={client}
      sessionId="s1"
      agent="claude"
      initialChrome={false}
      disabled={false}
      onError={onError}
      {...props}
      {...extra}
    />
  );
  const view = render(ui());
  return { updateSession, listModels, onError, update: (extra: BarProps) => view.rerender(ui(extra)) };
}

const chip = (label: string) => screen.getByRole('button', { name: `Effort: ${label}` });
const anyChip = () => screen.queryByRole('button', { name: /^Effort:/ });

describe('effort chip', () => {
  it('cycles Auto, low, medium, high and back without opening a sheet', async () => {
    const { updateSession } = setup();
    let label = 'Auto';
    for (const [effort, next] of [['low', 'Low'], ['medium', 'Medium'], ['high', 'High'], [undefined, 'Auto']] as const) {
      updateSession.mockResolvedValueOnce(saved(effort));
      fireEvent.click(chip(label));
      expect(updateSession).toHaveBeenLastCalledWith('s1', { effort: effort ?? null });
      await flush();
      label = next;
      expect(chip(label)).toBeInTheDocument();
    }
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('offers only the levels of the current model, loaded before the chip shows', async () => {
    const { updateSession } = setup({ initialModel: 'opus', initialEffort: 'high' }, ['high', 'max']);
    expect(anyChip()).not.toBeInTheDocument();
    await flush();
    updateSession.mockResolvedValue(saved('max'));
    fireEvent.click(chip('High'));
    expect(updateSession).toHaveBeenLastCalledWith('s1', { effort: 'max' });
    await flush();
  });

  it('shows no chip for agents or models without effort levels', async () => {
    for (const agent of ['opencode', 'copilot', 'native'] as AgentType[]) {
      setup({ agent });
      expect(anyChip()).not.toBeInTheDocument();
    }
    setup({ initialModel: 'opus' }, []);
    await flush();
    expect(anyChip()).not.toBeInTheDocument();
  });

  it('stays enabled during a turn and shows the pending dot until an event clears it', async () => {
    const { updateSession, update } = setup({ disabled: true });
    expect(screen.getByRole('button', { name: /^Model:/ })).toBeDisabled();
    updateSession.mockResolvedValue(saved('low', true));
    expect(chip('Auto')).toBeEnabled();
    fireEvent.click(chip('Auto'));
    await flush();
    expect(chip('Low')).toHaveTextContent('Low •');
    expect(chip('Low')).toHaveAttribute('title', 'Applies from the next turn');

    update({ liveSettings: { seq: 5, effort: 'low', effortPending: false } });
    expect(chip('Low')).not.toHaveTextContent('•');
  });

  it('keeps every rapid tap, sends one request at a time and the last choice wins', async () => {
    const { updateSession, update } = setup();
    const first = deferred<ReturnType<typeof saved>>();
    updateSession.mockReturnValueOnce(first.promise).mockResolvedValueOnce(saved('high'));
    fireEvent.click(chip('Auto'));
    fireEvent.click(chip('Low'));
    fireEvent.click(chip('Medium'));
    expect(chip('High')).toBeEnabled();
    expect(updateSession).toHaveBeenCalledTimes(1);

    // An echo of the older choice must not roll the chip back.
    update({ liveSettings: { seq: 2, effort: 'low', effortPending: false } });
    expect(chip('High')).toBeInTheDocument();

    await act(async () => first.resolve(saved('low')));
    await flush();
    expect(chip('High')).toBeInTheDocument();
    expect(updateSession.mock.calls).toEqual([
      ['s1', { effort: 'low' }],
      ['s1', { effort: 'high' }],
    ]);
  });

  it('does not roll back a change another client made after our echo', async () => {
    const { updateSession, update } = setup();
    const first = deferred<ReturnType<typeof saved>>();
    updateSession.mockReturnValueOnce(first.promise);
    fireEvent.click(chip('Auto'));
    update({ liveSettings: { seq: 1, effort: 'low', effortPending: false } });
    update({ liveSettings: { seq: 2, effort: 'high', effortPending: false } });
    await act(async () => first.resolve(saved('low')));
    await flush();
    expect(chip('High')).toBeInTheDocument();
    expect(updateSession).toHaveBeenCalledTimes(1);
  });

  it('still sends a queued local choice after another client changed the effort', async () => {
    const { updateSession, update } = setup();
    const first = deferred<ReturnType<typeof saved>>();
    updateSession.mockReturnValueOnce(first.promise).mockResolvedValueOnce(saved('medium'));
    fireEvent.click(chip('Auto'));
    fireEvent.click(chip('Low'));
    update({ liveSettings: { seq: 1, effort: 'low', effortPending: false } });
    update({ liveSettings: { seq: 2, effort: 'high', effortPending: false } });
    await act(async () => first.resolve(saved('low')));
    await flush();
    expect(updateSession).toHaveBeenLastCalledWith('s1', { effort: 'medium' });
    expect(chip('Medium')).toBeInTheDocument();
  });

  it('keeps the dot off when the turn ends between the echo and the response', async () => {
    const { updateSession, update } = setup({ disabled: true });
    const first = deferred<ReturnType<typeof saved>>();
    updateSession.mockReturnValueOnce(first.promise);
    fireEvent.click(chip('Auto'));
    update({ liveSettings: { seq: 1, effort: 'low', effortPending: true } });
    update({ liveSettings: { seq: 2, effort: 'low', effortPending: false } });
    await act(async () => first.resolve(saved('low', true)));
    await flush();
    expect(chip('Low')).not.toHaveTextContent('•');
  });

  it('sends a queued choice after a failure even if it equals the confirmed value', async () => {
    const { updateSession, onError } = setup({ initialEffort: 'low' });
    const first = deferred<ReturnType<typeof saved>>();
    updateSession.mockReturnValueOnce(first.promise).mockResolvedValueOnce(saved('low'));
    // low -> medium (in flight) -> high -> Auto -> low (the confirmed value)
    for (const label of ['Low', 'Medium', 'High', 'Auto']) fireEvent.click(chip(label));
    await act(async () => first.reject(new Error('nope')));
    await flush();
    expect(updateSession.mock.calls).toEqual([
      ['s1', { effort: 'medium' }],
      ['s1', { effort: 'low' }],
    ]);
    expect(chip('Low')).toBeInTheDocument();
    expect(onError).not.toHaveBeenCalledWith('nope');
  });

  it('reverts with an error when the request fails', async () => {
    const { updateSession, onError } = setup({ initialEffort: 'low' });
    updateSession.mockRejectedValue(new Error('nope'));
    fireEvent.click(chip('Low'));
    await flush();
    expect(chip('Low')).toBeInTheDocument();
    expect(onError).toHaveBeenLastCalledWith('nope');
  });

  it('follows changes made in other clients', () => {
    const { update } = setup();
    update({ liveSettings: { seq: 1, effort: 'high', effortPending: true } });
    expect(chip('High')).toHaveTextContent('High •');
    update({ liveSettings: { seq: 2, effortPending: false } });
    expect(chip('Auto')).toBeInTheDocument();
  });

  it('applies session_settings in the chat without adding a message bubble', () => {
    let handlers: StreamHandlers | undefined;
    const client = {
      connectStream: vi.fn((_s: string, _n: number, h: StreamHandlers) => {
        handlers = h;
        return { close: vi.fn() };
      }),
    } as unknown as TillrClient;
    render(
      <ChatScreen
        client={client}
        sessionId="s1"
        agent="claude"
        projectName="p"
        title="t"
        initialMessages={[]}
        initialEffort="low"
        initialEffortPending
        onBack={() => {}}
      />,
    );
    expect(chip('Low')).toHaveTextContent('Low •');
    act(() =>
      handlers!.onEvent({
        seq: 1,
        timestamp: '2026-12-27T10:00:00Z',
        event: { type: 'session_settings', effort: 'high', effortPending: false },
      }),
    );
    expect(chip('High')).not.toHaveTextContent('•');
    // The empty state stays: the event must not open an assistant bubble.
    expect(screen.getByText(/Send a prompt to start working/)).toBeInTheDocument();
  });

  it('cycles the effort of a new chat from the composer row', async () => {
    const onStart = vi.fn();
    render(
      <NewChatPage
        {...({ projects: [], conversations: [], quota: null, onStart, onTogglePin: vi.fn() } as unknown as Parameters<
          typeof NewChatPage
        >[0])}
      />,
    );
    const row = screen.getByRole('button', { name: 'Select project folder' }).parentElement!;
    fireEvent.click(within(row).getByRole('button', { name: 'Effort: Auto' }));
    expect(within(row).getByRole('button', { name: 'Effort: Low' })).toBeInTheDocument();
  });
});
