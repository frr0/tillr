import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import type { ChatMessage, StreamEventPayload } from '@shellgui/shared';
import {
  DelegationCard,
  applyDelegationEvent,
  formatDelegationLog,
  formatElapsed,
  isDelegateToolCovered,
  markDelegationDiscarded,
  type DelegationEntry,
} from '../src/components/DelegationCard';
import { MessageBubble } from '../src/components/MessageBubble';

type Ev = Extract<StreamEventPayload, { type: 'delegation_started' | 'delegation_progress' | 'delegation_finished' }>;
type Started = Extract<Ev, { type: 'delegation_started' }>;
type Finished = Extract<Ev, { type: 'delegation_finished' }>;

const started = (id: string, over: Partial<Started> = {}): Ev => ({
  type: 'delegation_started', delegationId: id, agent: 'codex', task: 'Add tests for quota.ts',
  branch: `helm/delegate-${id}`, worktreePath: `/wt/${id}`, startedAt: '2026-12-21T10:00:00.000Z', ...over,
});
const progress = (id: string, activity: string): Ev => ({ type: 'delegation_progress', delegationId: id, activity });
const finished = (id: string, over: Partial<Finished> = {}): Ev => ({
  type: 'delegation_finished', delegationId: id, status: 'done', summary: 'added 4 tests', changedFiles: ['a.ts', 'b.ts', 'c.ts'],
  endedAt: '2026-12-21T10:03:10.000Z', ...over,
});

function entry(over: Partial<DelegationEntry> = {}): DelegationEntry {
  return {
    id: 'a1b2', seq: 1, agent: 'codex', task: 'Add tests for quota.ts', branch: 'helm/delegate-a1b2', worktreePath: '/wt/a1b2',
    startedAt: '2026-12-21T10:00:00.000Z', phase: 'done', summary: 'added 4 tests', changedFiles: ['a.ts', 'b.ts', 'c.ts'],
    endedAt: '2026-12-21T10:03:10.000Z', discarded: false, afterMessageCount: 1, ...over,
  };
}

function client() {
  return {
    cancelDelegation: vi.fn().mockResolvedValue({ cancelled: true }),
    getDelegationLog: vi.fn().mockResolvedValue({ events: [{ timestamp: 't', event: { type: 'text_delta', text: 'child said hi' } }] }),
    getDelegationDiff: vi.fn().mockResolvedValue({ diff: 'diff --git a/x b/x' }),
    discardDelegation: vi.fn().mockResolvedValue({ discarded: true }),
  };
}

afterEach(() => vi.useRealTimers());

describe('applyDelegationEvent', () => {
  it('reduces started -> progress -> finished', () => {
    let list = applyDelegationEvent([], started('d1'), 1, 2);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ phase: 'running', afterMessageCount: 2, discarded: false });
    list = applyDelegationEvent(list, progress('d1', 'running vitest'), 2, 3);
    expect(list[0].activity).toBe('running vitest');
    list = applyDelegationEvent(list, finished('d1'), 3, 3);
    expect(list[0]).toMatchObject({ phase: 'done', summary: 'added 4 tests', afterMessageCount: 2 });
    expect(list[0].changedFiles).toHaveLength(3);
  });

  it('tracks multiple delegations independently', () => {
    let list = applyDelegationEvent([], started('d1'), 1, 1);
    list = applyDelegationEvent(list, finished('d1', { status: 'failed', error: 'quota' }), 2, 1);
    list = applyDelegationEvent(list, started('d2', { agent: 'agy' }), 3, 2);
    list = applyDelegationEvent(list, progress('d2', 'editing'), 4, 2);
    expect(list.map((e) => [e.id, e.phase, e.activity])).toEqual([['d1', 'failed', undefined], ['d2', 'running', 'editing']]);
    expect(list[0].error).toBe('quota');
  });

  it('ignores progress/finished for unknown ids and replayed events', () => {
    const base = applyDelegationEvent([], started('d1'), 5, 1);
    expect(applyDelegationEvent(base, progress('nope', 'x'), 6, 1)).toBe(base);
    expect(applyDelegationEvent(base, finished('nope'), 6, 1)).toBe(base);
    expect(applyDelegationEvent(base, progress('d1', 'old'), 5, 1)).toBe(base);
    expect(applyDelegationEvent(base, started('d1'), 9, 1)).toBe(base);
  });

  it('does not let late progress reopen a finished delegation', () => {
    let list = applyDelegationEvent([], started('d1'), 1, 1);
    list = applyDelegationEvent(list, finished('d1'), 2, 1);
    list = applyDelegationEvent(list, progress('d1', 'late'), 3, 1);
    expect(list[0].phase).toBe('done');
    expect(list[0].activity).toBeUndefined();
  });
});

describe('DelegationCard', () => {
  it('renders a running card with live timer, activity and Cancel', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    vi.setSystemTime(new Date('2026-12-21T10:01:42.000Z'));
    const c = client();
    render(<DelegationCard entry={entry({ phase: 'running', endedAt: undefined, summary: undefined, changedFiles: [], activity: 'running vitest…' })} sessionId="s1" client={c} />);
    expect(screen.getByText('⇄ Delegate → codex')).toBeInTheDocument();
    expect(screen.getByText('● running 01:42')).toBeInTheDocument();
    expect(screen.getByText(/Add tests for quota.ts/)).toBeInTheDocument();
    expect(screen.getByText('worktree: helm/delegate-a1b2')).toBeInTheDocument();
    expect(screen.getByText('▸ last activity: running vitest…')).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(3000); });
    expect(screen.getByText('● running 01:45')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(c.cancelDelegation).toHaveBeenCalledWith('s1', 'a1b2');
    await act(async () => { await Promise.resolve(); });
  });

  it('renders a done card with summary, file count and action buttons', () => {
    render(<DelegationCard entry={entry()} sessionId="s1" client={client()} />);
    expect(screen.getByText('✓ done 03:10')).toBeInTheDocument();
    expect(screen.getByText(/Summary: added 4 tests/)).toBeInTheDocument();
    expect(screen.getByText(/3 files changed · helm\/delegate-a1b2/)).toBeInTheDocument();
    for (const name of ['View log', 'View diff', 'Discard worktree']) {
      expect(screen.getByRole('button', { name })).toBeEnabled();
    }
  });

  it('renders failed and cancelled cards with the reason', () => {
    const { rerender } = render(<DelegationCard entry={entry({ phase: 'failed', summary: undefined, error: 'quota below 10%', changedFiles: [] })} sessionId="s1" client={client()} />);
    expect(screen.getByText('✕ failed 03:10')).toBeInTheDocument();
    expect(screen.getByText('quota below 10%')).toBeInTheDocument();
    expect(screen.getByText(/0 files changed/)).toBeInTheDocument();
    rerender(<DelegationCard entry={entry({ phase: 'cancelled', summary: undefined, error: undefined })} sessionId="s1" client={client()} />);
    expect(screen.getByText('✕ cancelled 03:10')).toBeInTheDocument();
    expect(screen.getByText('Cancelled')).toBeInTheDocument();
  });

  it('opens log and diff sheets with fetched text', async () => {
    const c = client();
    render(<DelegationCard entry={entry()} sessionId="s1" client={c} />);
    fireEvent.click(screen.getByRole('button', { name: 'View log' }));
    expect(c.getDelegationLog).toHaveBeenCalledWith('s1', 'a1b2');
    await waitFor(() => expect(screen.getByText('child said hi')).toBeInTheDocument());
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: 'View diff' }));
    expect(c.getDelegationDiff).toHaveBeenCalledWith('s1', 'a1b2');
    await waitFor(() => expect(screen.getByText('diff --git a/x b/x')).toBeInTheDocument());
  });

  it('does not reopen a sheet closed while its fetch is in flight', async () => {
    let resolveLog: (value: { events: Array<{ timestamp: string; event: StreamEventPayload }> }) => void = () => {};
    const c = client();
    c.getDelegationLog.mockReturnValue(new Promise((resolve) => { resolveLog = resolve; }));
    render(<DelegationCard entry={entry()} sessionId="s1" client={c} />);
    fireEvent.click(screen.getByRole('button', { name: 'View log' }));
    expect(screen.getByRole('dialog', { name: 'Delegation log' })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Delegation log' })).not.toBeInTheDocument();
    await act(async () => {
      resolveLog({ events: [{ timestamp: 't', event: { type: 'text_delta', text: 'late' } }] });
      await Promise.resolve();
    });
    expect(screen.queryByRole('dialog', { name: 'Delegation log' })).not.toBeInTheDocument();
  });

  it('shows REST errors inline', async () => {
    const c = client();
    c.getDelegationDiff.mockRejectedValue(new Error('Delegation not found'));
    render(<DelegationCard entry={entry()} sessionId="s1" client={c} />);
    fireEvent.click(screen.getByRole('button', { name: 'View diff' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Delegation not found');
  });

  it('discards only after confirmation and then disables worktree buttons', async () => {
    const c = client();
    const onDiscarded = vi.fn();
    const { rerender } = render(<DelegationCard entry={entry()} sessionId="s1" client={c} onDiscarded={onDiscarded} />);
    fireEvent.click(screen.getByRole('button', { name: 'Discard worktree' }));
    expect(c.discardDelegation).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Keep' }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard worktree' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(c.discardDelegation).toHaveBeenCalledWith('s1', 'a1b2'));
    await waitFor(() => expect(onDiscarded).toHaveBeenCalledWith('a1b2'));
    rerender(<DelegationCard entry={markDelegationDiscarded([entry()], 'a1b2')[0]} sessionId="s1" client={c} />);
    for (const name of ['View log', 'View diff', 'Discard worktree']) {
      expect(screen.getByRole('button', { name })).toBeDisabled();
    }
  });
});

describe('generic delegate tool card replacement', () => {
  const message = (name: string, input: unknown): ChatMessage => ({
    id: 'm1', role: 'assistant', text: '', createdAt: '2026-12-21T10:00:00.000Z',
    toolCalls: [{ id: 't1', name, input, status: 'done', output: '{"status":"done"}' }],
  } as ChatMessage);
  const input = { agent: 'codex', task: 'Add tests for quota.ts' };

  it('matches delegate tool names with MCP prefixes only when a delegation exists', () => {
    const tool = { id: 't', name: 'mcp__helm__delegate', input, status: 'done' as const };
    expect(isDelegateToolCovered(tool, [])).toBe(false);
    expect(isDelegateToolCovered(tool, [entry()])).toBe(true);
    expect(isDelegateToolCovered({ ...tool, name: 'Bash' }, [entry()])).toBe(false);
    expect(isDelegateToolCovered({ ...tool, input: { agent: 'agy', task: 'x' } }, [entry()])).toBe(false);
  });

  it('hides the generic card for a covered delegate call', () => {
    const { container, rerender } = render(<MessageBubble message={message('mcp__helm__delegate', input)} delegations={[entry()]} />);
    expect(container.textContent).not.toContain('delegate');
    rerender(<MessageBubble message={message('mcp__helm__delegate', input)} />);
    expect(container.textContent).toContain('delegate');
  });
});

describe('formatElapsed', () => {
  it('formats mm:ss', () => {
    expect(formatElapsed(102_000)).toBe('01:42');
    expect(formatElapsed(-5)).toBe('00:00');
    expect(formatElapsed(Number.NaN)).toBe('00:00');
  });
});

describe('formatDelegationLog', () => {
  it('renders text, tool uses, results and errors', () => {
    const text = formatDelegationLog([
      { event: { type: 'text_delta', text: 'working' } },
      { event: { type: 'tool_use', name: 'Bash', input: {} } } as never,
      { event: { type: 'tool_result', output: 'x'.repeat(600), isError: true } } as never,
      { event: { type: 'error', message: 'boom' } } as never,
    ]);
    expect(text).toContain('working');
    expect(text).toContain('▸ Bash');
    expect(text).toContain('✕ ' + 'x'.repeat(500));
    expect(text).not.toContain('x'.repeat(501));
    expect(text).toContain('✕ boom');
  });
});
