import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import type { ConversationSummary, SequencedEvent, SubagentInfo } from '@shellgui/shared';
import type { ShellGuiClient, StreamHandlers } from '../src/api/client';
import { ChatScreen } from '../src/screens/ChatScreen';
import { ChatsDrawer } from '../src/components/ChatsDrawer';
import { SubagentsPanel, formatElapsed } from '../src/components/SubagentsPanel';

const T0 = '2026-12-20T10:00:00Z';
const agent = (over: Partial<SubagentInfo>): SubagentInfo => ({
  id: 'a1',
  name: 'Desktop home layout',
  status: 'running',
  startedAt: T0,
  ...over,
});

afterEach(() => {
  vi.useRealTimers();
});

describe('formatElapsed', () => {
  it('formats seconds, minutes and hours', () => {
    expect(formatElapsed(-5)).toBe('0s');
    expect(formatElapsed(45_000)).toBe('45s');
    expect(formatElapsed(65_000)).toBe('1m 05s');
    expect(formatElapsed(192_000)).toBe('3m 12s');
    expect(formatElapsed(3_720_000)).toBe('1h 02m');
  });
});

describe('SubagentsPanel', () => {
  it('uses singular/plural headers and toggles via an aria-expanded button', () => {
    const { rerender } = render(<SubagentsPanel subagents={[agent({ activity: 'Running cargo build' })]} />);
    const header = screen.getByRole('button', { name: /1 subagent working/ });
    expect(header).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('Running cargo build')).toBeInTheDocument();
    fireEvent.click(header);
    expect(header).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('Running cargo build')).not.toBeInTheDocument();
    rerender(<SubagentsPanel subagents={[agent({}), agent({ id: 'a2', name: 'B' })]} />);
    expect(screen.getByRole('button', { name: /2 subagents working/ })).toBeInTheDocument();
  });

  it('renders done and error rows with fixed durations', () => {
    render(
      <SubagentsPanel
        subagents={[
          agent({}),
          agent({ id: 'd', name: 'Explore UI code', status: 'done', activity: 'Reading old.ts', endedAt: '2026-12-20T10:01:05Z' }),
          agent({ id: 'e', name: 'Broken one', status: 'error', endedAt: '2026-12-20T10:00:09Z' }),
        ]}
      />,
    );
    expect(screen.getByText('finished')).toBeInTheDocument();
    expect(screen.getByText('failed')).toBeInTheDocument();
    expect(screen.getByText('1m 05s')).toBeInTheDocument();
    expect(screen.getByText('9s')).toBeInTheDocument();
    expect(screen.getAllByTestId('subagent-row')).toHaveLength(3);
  });

  it('ticks the elapsed time of running agents every second', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-20T10:00:10Z'));
    render(<SubagentsPanel subagents={[agent({})]} />);
    expect(screen.getByText('10s')).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(screen.getByText('13s')).toBeInTheDocument();
  });
});

function setupChat(initialSubagents?: SubagentInfo[]) {
  let handlers: StreamHandlers | null = null;
  const client = {
    connectStream: vi.fn((_s: string, _n: number, h: StreamHandlers) => {
      handlers = h;
      h.onStatus?.('connected');
      return { close: vi.fn() };
    }),
  } as unknown as ShellGuiClient;
  const ui = (sessionId: string, subs?: SubagentInfo[]) => (
    <ChatScreen
      client={client}
      key={sessionId}
      sessionId={sessionId}
      agent="claude"
      projectName="p"
      title="t"
      initialMessages={[{ id: 'm1', role: 'user', text: 'hi', createdAt: T0 }]}
      initialSubagents={subs}
      onBack={() => {}}
    />
  );
  const view = render(ui('s1', initialSubagents));
  let seq = 0;
  const emit = (event: SequencedEvent['event']) =>
    act(() => handlers?.onEvent({ seq: ++seq, timestamp: T0, event }));
  const loseSession = () => act(() => handlers?.onSessionLost?.());
  return { view, ui, emit, loseSession };
}

describe('ChatScreen subagents', () => {
  it('replaces the Thinking pill while subagents run and restores it when cleared', () => {
    const { emit } = setupChat();
    emit({ type: 'status_change', status: 'running' });
    expect(screen.getByText(/thinking\.\.\./i)).toBeInTheDocument();
    emit({ type: 'subagents_updated', subagents: [agent({})] });
    expect(screen.queryByText(/thinking\.\.\./i)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /1 subagent working/ })).toBeInTheDocument();
    emit({ type: 'subagents_updated', subagents: [agent({}), agent({ id: 'a2', name: 'Other' })] });
    expect(screen.getByRole('button', { name: /2 subagents working/ })).toBeInTheDocument();
    emit({ type: 'subagents_updated', subagents: [] });
    expect(screen.queryByRole('button', { name: /subagents? working/ })).not.toBeInTheDocument();
    expect(screen.getByText(/thinking\.\.\./i)).toBeInTheDocument();
  });

  it('removes the panel when the session is lost, e.g. after a daemon restart', () => {
    const { loseSession } = setupChat([agent({})]);
    expect(screen.getByRole('button', { name: /1 subagent working/ })).toBeInTheDocument();
    loseSession();
    expect(screen.queryByRole('button', { name: /subagents? working/ })).not.toBeInTheDocument();
  });

  it('initialises from the session response, does not add messages, and resets on another chat', () => {
    const { view, ui, emit } = setupChat([agent({})]);
    expect(screen.getByRole('button', { name: /1 subagent working/ })).toBeInTheDocument();
    const before = document.querySelectorAll('[data-message-id], .prose').length;
    emit({ type: 'subagents_updated', subagents: [agent({ activity: 'Reading files' })] });
    expect(document.querySelectorAll('[data-message-id], .prose').length).toBe(before);
    expect(screen.getByText('Reading files')).toBeInTheDocument();
    view.rerender(ui('s2', undefined));
    expect(screen.queryByRole('button', { name: /subagents? working/ })).not.toBeInTheDocument();
  });
});

describe('ChatsDrawer subagent count', () => {
  it('shows the count next to the running dot', () => {
    const conv = (id: string, runningSubagents?: number): ConversationSummary =>
      ({ id, agent: 'claude', cwd: '/a/b', title: `T ${id}`, updatedAt: T0, running: true, runningSubagents }) as ConversationSummary;
    render(
      <ChatsDrawer
        open
        conversations={[conv('a', 2), conv('b')]}
        loading={false}
        onClose={() => {}}
        onNewChat={() => {}}
        onOpenConversation={() => {}}
        onRefresh={() => {}}
        onOpenSettings={() => {}}
      />,
    );
    const dot = screen.getByRole('img', { name: 'Running, 2 subagents' });
    expect(dot).toHaveTextContent('2');
    expect(screen.getByRole('img', { name: 'Running' })).toHaveTextContent('');
  });
});
