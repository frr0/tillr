import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, act, within } from '@testing-library/react';
import type { ChatMessage, ConversationSummary, SequencedEvent, SubagentInfo } from '@tillr/shared';
import type { TillrClient, StreamHandlers } from '../src/api/client';
import { ChatScreen } from '../src/screens/ChatScreen';
import { ChatsDrawer } from '../src/components/ChatsDrawer';
import { SubagentsPanel, formatElapsed } from '../src/components/SubagentsPanel';
import { ToolCallCard } from '../src/components/ToolCallCard';

const T0 = '2026-12-20T10:00:00Z';
const agent = (over: Partial<SubagentInfo>): SubagentInfo => ({
  id: 'a1',
  name: 'Desktop home layout',
  status: 'running',
  startedAt: T0,
  ...over,
});

const originalInnerWidth = window.innerWidth;

afterEach(() => {
  vi.useRealTimers();
  Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: originalInnerWidth });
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
  it('enforces single-spinner rule: 1 spinner collapsed, 0 in expanded header, 1 per running row', () => {
    Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 1024 });
    const { container } = render(
      <SubagentsPanel
        subagents={[
          agent({
            id: 's1',
            name: 'Explore',
            activity: 'Running cargo build',
            toolCount: 2,
            recentTools: [
              { id: 't1', name: 'Read', summary: 'src/app.rs', status: 'done' },
              { id: 't2', name: 'Bash', summary: 'cargo build', status: 'running' },
            ],
          }),
          agent({ id: 'd1', name: 'Fix tests', kind: 'delegation', engine: 'claude', status: 'done', endedAt: '2026-12-20T10:00:40Z' }),
        ]}
      />,
    );

    const header = screen.getByTestId('activity-panel-header');
    // Always defaults collapsed even on wide viewports
    expect(header).toHaveAttribute('aria-expanded', 'false');
    expect(header.querySelectorAll('.animate-spin')).toHaveLength(1);
    expect(container.querySelectorAll('.animate-spin')).toHaveLength(1);

    // Expanding shows static header (ZERO spinner) and 1 spinner per running row
    fireEvent.click(header);
    expect(header).toHaveAttribute('aria-expanded', 'true');
    expect(header).toHaveTextContent('Activity · 1 active, 1 done');
    expect(header.querySelector('.animate-spin')).toBeNull();
    // Only the 1 running row spins (not the done row)
    expect(container.querySelectorAll('.animate-spin')).toHaveLength(1);

    // Expanding a row with a running recentTool adds ZERO extra spinners
    fireEvent.click(within(screen.getAllByTestId('subagent-row')[0]).getByRole('button'));
    expect(screen.getByTestId('activity-row-details')).toBeInTheDocument();
    expect(container.querySelectorAll('.animate-spin')).toHaveLength(1);

    // Collapsing shows exactly 1 spinner in the 1-line bar
    fireEvent.click(header);
    expect(header).toHaveAttribute('aria-expanded', 'false');
    expect(header.querySelectorAll('.animate-spin')).toHaveLength(1);
    expect(container.querySelectorAll('.animate-spin')).toHaveLength(1);
  });

  it('defaults collapsed on narrow screens (<640px) and shows grouped summary by kind', () => {
    Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 390 });
    render(
      <SubagentsPanel
        subagents={[
          agent({ id: 's1', kind: 'subagent', name: 'Explore' }),
          agent({ id: 'd1', kind: 'delegation', engine: 'claude', name: 'Worker' }),
          agent({ id: 'b1', kind: 'background', name: 'Dev server' }),
        ]}
      />,
    );
    const header = screen.getByTestId('activity-panel-header');
    expect(header).toHaveAttribute('aria-expanded', 'false');
    expect(header).toHaveTextContent('1 subagent · 1 worker (claude) · 1 bg');
    expect(header.querySelectorAll('.animate-spin')).toHaveLength(1);
  });

  it('counts only running items in the collapsed summary, but all items when expanded', () => {
    const endedAt = '2026-12-20T10:00:20Z';
    render(
      <SubagentsPanel
        subagents={[
          agent({ id: 's1', name: 'Explore' }),
          agent({ id: 's2', name: 'Old search', status: 'done', endedAt }),
          agent({ id: 'd1', name: 'Fix auth', kind: 'delegation', engine: 'claude' }),
          agent({ id: 'd2', name: 'Old fix', kind: 'delegation', engine: 'codex', status: 'done', endedAt }),
          agent({ id: 'b1', name: 'Old build', kind: 'background', status: 'done', endedAt }),
          agent({ id: 'e1', name: 'Broken', status: 'error', endedAt }),
        ]}
      />,
    );
    const header = screen.getByTestId('activity-panel-header');
    expect(header).toHaveTextContent('1 subagent · 1 worker (claude)');
    expect(header).not.toHaveTextContent(/subagents|workers|codex|bg/);

    fireEvent.click(header);
    expect(header).toHaveTextContent('Activity · 2 active, 3 done, 1 failed');
    expect(screen.getAllByTestId('subagent-row')).toHaveLength(6);
  });

  it('defaults closed on wide viewports, does not auto-expand on new batches, and auto-collapses manually opened panel when finished', () => {
    Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 1024 });
    const { rerender, container } = render(
      <SubagentsPanel
        subagents={[
          agent({ id: 's1', kind: 'subagent', name: 'A' }),
          agent({ id: 's2', kind: 'subagent', name: 'B' }),
          agent({ id: 'd1', kind: 'delegation', engine: 'claude', name: 'W' }),
        ]}
      />,
    );
    const header = screen.getByTestId('activity-panel-header');
    expect(header).toHaveAttribute('aria-expanded', 'false');

    // User manually opens it
    fireEvent.click(header);
    expect(header).toHaveAttribute('aria-expanded', 'true');

    // Finish all items -> auto-collapses with 0 spinners
    rerender(
      <SubagentsPanel
        subagents={[
          agent({ id: 's1', kind: 'subagent', name: 'A', status: 'done', endedAt: '2026-12-20T10:00:20Z' }),
          agent({ id: 's2', kind: 'subagent', name: 'B', status: 'done', endedAt: '2026-12-20T10:00:40Z' }),
          agent({ id: 'd1', kind: 'delegation', engine: 'claude', name: 'W', status: 'done', endedAt: '2026-12-20T10:00:35Z' }),
        ]}
      />,
    );
    expect(header).toHaveAttribute('aria-expanded', 'false');
    expect(header).toHaveTextContent('Activity · 40s');
    expect(header).not.toHaveTextContent(/subagent|worker|bg/);
    expect(container.querySelector('.animate-spin')).toBeNull();

    // Still re-openable to inspect
    fireEvent.click(header);
    expect(header).toHaveAttribute('aria-expanded', 'true');
    expect(header).toHaveTextContent('Activity · 3 done');

    // Close manually, then start a new running batch -> stays closed (no auto-expand)
    fireEvent.click(header);
    expect(header).toHaveAttribute('aria-expanded', 'false');
    rerender(
      <SubagentsPanel
        subagents={[agent({ id: 'n1', name: 'New task', status: 'running' })]}
      />,
    );
    expect(header).toHaveAttribute('aria-expanded', 'false');
  });

  it('bounds the expanded list height and enables vertical scrolling', () => {
    Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 1024 });
    const many = Array.from({ length: 30 }, (_, i) =>
      agent({ id: `a${i}`, name: `Long running task number ${i}`, activity: `Working on step ${i}` }),
    );
    const { container } = render(<SubagentsPanel subagents={many} />);
    fireEvent.click(screen.getByTestId('activity-panel-header'));
    const list = container.querySelector('#subagents-list');
    expect(list).not.toBeNull();
    expect(list?.className).toContain('overflow-y-auto');
    expect(list?.className).toContain('max-h-[min(14rem,30dvh)]');
    expect(screen.getAllByTestId('subagent-row')).toHaveLength(30);
  });

  it('renders kind/engine badges and expands row details for recentTools and delegation cancel', () => {
    Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 1024 });
    const onCancel = vi.fn();
    render(
      <SubagentsPanel
        onCancelDelegation={onCancel}
        subagents={[
          agent({ id: 's1', name: 'Default kind' }),
          agent({
            id: 'd1',
            name: 'Claude worker',
            kind: 'delegation',
            engine: 'claude',
            status: 'running',
            branch: 'tillr/delegate-1',
            changedFiles: ['src/a.ts', 'src/b.ts'],
            summary: 'Editing files',
            toolCount: 8,
            recentTools: [{ id: 't1', name: 'Edit', summary: 'src/a.ts', status: 'done' }],
          }),
          agent({ id: 'b1', name: 'Build watch', kind: 'background', status: 'error', endedAt: '2026-12-20T10:00:09Z' }),
        ]}
      />,
    );

    fireEvent.click(screen.getByTestId('activity-panel-header'));
    expect(screen.getByText('subagent')).toBeInTheDocument();
    expect(screen.getByText('worker · claude')).toBeInTheDocument();
    expect(screen.getByText('bg')).toBeInTheDocument();
    expect(screen.getAllByText('8 tools').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('failed')).toBeInTheDocument();
    expect(screen.getByText('9s')).toBeInTheDocument();

    const rows = screen.getAllByTestId('subagent-row');
    fireEvent.click(within(rows[1]).getByRole('button'));
    const details = screen.getByTestId('activity-row-details');
    expect(details).toHaveTextContent('branch: tillr/delegate-1');
    expect(details).toHaveTextContent('src/a.ts');
    expect(details).toHaveTextContent('src/b.ts');
    expect(details).toHaveTextContent('Editing files');
    expect(details).toHaveTextContent('Edit');
    fireEvent.click(within(details).getByRole('button', { name: 'Cancel' }));
    expect(onCancel).toHaveBeenCalledWith('d1');
  });

  it('ticks the elapsed time of running agents every second', () => {
    Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 1024 });
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-20T10:00:10Z'));
    render(<SubagentsPanel subagents={[agent({})]} />);
    expect(screen.getByText('10s')).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(screen.getByText('13s')).toBeInTheDocument();
  });

  it('does not render a stray 0 when toolCount is 0', () => {
    Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 1024 });
    const { container } = render(<SubagentsPanel subagents={[agent({ toolCount: 0 })]} />);
    fireEvent.click(screen.getByTestId('activity-panel-header'));
    const row = screen.getByTestId('subagent-row');
    fireEvent.click(within(row).getByRole('button'));
    expect(within(row).queryByText('0')).not.toBeInTheDocument();
    expect(container.textContent).not.toMatch(/\b0\b/);
  });
});

describe('ToolCallCard', () => {
  it('suppresses spinner when tracked in Activity panel and renders nested child tools on expand', () => {
    const { container } = render(
      <ToolCallCard
        tool={{ id: 'agent-1', name: 'Agent', input: { description: 'Audit auth flow' }, status: 'running' }}
        trackedInPanel
        childTools={[
          { id: 'c1', name: 'Read', input: { file_path: 'src/auth.ts' }, status: 'done', parentToolUseId: 'agent-1' },
          { id: 'c2', name: 'Bash', input: { command: 'npm test' }, status: 'running', parentToolUseId: 'agent-1' },
        ]}
      />,
    );
    expect(screen.getByText('Audit auth flow')).toBeInTheDocument();
    expect(screen.getByText('2 tools')).toBeInTheDocument();
    expect(screen.getByTestId('tool-active-badge')).toHaveTextContent('active');
    expect(container.querySelector('.animate-spin')).toBeNull();

    fireEvent.click(screen.getByRole('button'));
    expect(screen.getAllByTestId('child-tool-row')).toHaveLength(2);
    expect(screen.getByText('src/auth.ts')).toBeInTheDocument();
    expect(screen.getByText('npm test')).toBeInTheDocument();
    // Still zero spinners inside nested child tools
    expect(container.querySelector('.animate-spin')).toBeNull();
  });
});

function setupChat(initialSubagents?: SubagentInfo[], initialMessages?: ChatMessage[]) {
  let handlers: StreamHandlers | null = null;
  const cancelDelegation = vi.fn().mockResolvedValue({ cancelled: true });
  const client = {
    connectStream: vi.fn((_s: string, _n: number, h: StreamHandlers) => {
      handlers = h;
      h.onStatus?.('connected');
      return { close: vi.fn() };
    }),
    cancelDelegation,
  } as unknown as TillrClient;
  const ui = (sessionId: string, subs?: SubagentInfo[]) => (
    <ChatScreen
      client={client}
      key={sessionId}
      sessionId={sessionId}
      agent="claude"
      projectName="p"
      title="t"
      initialMessages={initialMessages ?? [{ id: 'm1', role: 'user', text: 'hi', createdAt: T0 }]}
      initialSubagents={subs}
      onBack={() => {}}
    />
  );
  const view = render(ui('s1', initialSubagents));
  let seq = 0;
  const emit = (event: SequencedEvent['event']) =>
    act(() => handlers?.onEvent({ seq: ++seq, timestamp: T0, event }));
  const loseSession = () => act(() => handlers?.onSessionLost?.());
  return { view, ui, emit, loseSession, cancelDelegation };
}

describe('ChatScreen subagents', () => {
  it('hides Thinking pill while subagents or main tools run, keeps panel after done, and clears on empty list', () => {
    Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 1024 });
    const { emit } = setupChat();
    emit({ type: 'status_change', status: 'running' });
    expect(screen.getByText(/thinking…/i)).toBeInTheDocument();

    // Main-thread tool hides Thinking pill
    emit({ type: 'tool_use', id: 'main-t1', name: 'Read', input: { file_path: 'a.ts' } });
    expect(screen.queryByText(/thinking…/i)).not.toBeInTheDocument();
    emit({ type: 'tool_result', id: 'main-t1', output: 'ok' });
    expect(screen.getByText(/thinking…/i)).toBeInTheDocument();

    // Subagent hides Thinking pill and shows Activity panel (collapsed) above composer
    emit({ type: 'subagents_updated', subagents: [agent({})] });
    expect(screen.queryByText(/thinking…/i)).not.toBeInTheDocument();
    expect(screen.getByTestId('activity-panel-header')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByTestId('activity-panel-header')).toHaveTextContent('1 subagent');

    emit({ type: 'subagents_updated', subagents: [agent({}), agent({ id: 'a2', name: 'Other' })] });
    expect(screen.getByTestId('activity-panel-header')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByTestId('activity-panel-header')).toHaveTextContent('2 subagents');

    // Finished subagents stay visible (collapsed) until cleared by next turn
    emit({
      type: 'subagents_updated',
      subagents: [agent({ status: 'done', endedAt: '2026-12-20T10:00:12Z' })],
    });
    expect(screen.getByTestId('activity-panel')).toBeInTheDocument();
    expect(screen.getByTestId('activity-panel-header')).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByText(/thinking…/i)).toBeInTheDocument();

    // Empty list clears panel
    emit({ type: 'subagents_updated', subagents: [] });
    expect(screen.queryByTestId('activity-panel')).not.toBeInTheDocument();
    expect(screen.getByText(/thinking…/i)).toBeInTheDocument();
  });

  it('nests child tool_use events under parent Agent card and suppresses duplicate parent spinner', () => {
    Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 1024 });
    const { emit } = setupChat();
    emit({ type: 'status_change', status: 'running' });
    emit({ type: 'tool_use', id: 'tu-agent', name: 'Agent', input: { description: 'Research codebase' } });
    emit({
      type: 'subagents_updated',
      subagents: [agent({ id: 'sub-1', name: 'Research codebase', toolUseId: 'tu-agent', status: 'running' })],
    });
    // Child tool arrives in stream with parentToolUseId
    emit({
      type: 'tool_use',
      id: 'tu-child-1',
      name: 'Grep',
      input: { query: 'SubagentInfo' },
      parentToolUseId: 'tu-agent',
    });
    emit({
      type: 'tool_result',
      id: 'tu-child-1',
      output: 'found 3 matches',
      parentToolUseId: 'tu-agent',
    });

    // Duplicate child tool_use with the same id is ignored
    emit({
      type: 'tool_use',
      id: 'tu-child-1',
      name: 'Grep',
      input: { query: 'SubagentInfo' },
      parentToolUseId: 'tu-agent',
    });

    // Only the parent Agent card renders top-level
    const cards = screen.getAllByTestId('tool-call-card');
    expect(cards).toHaveLength(1);
    expect(cards[0]).toHaveAttribute('data-tool-name', 'Agent');
    expect(within(cards[0]).getByTestId('tool-active-badge')).toHaveTextContent('active');
    expect(cards[0].querySelector('.animate-spin')).toBeNull();
    expect(within(cards[0]).getByText('1 tool')).toBeInTheDocument();

    // Expanding parent reveals nested child tool
    fireEvent.click(within(cards[0]).getByRole('button'));
    expect(within(cards[0]).getAllByTestId('child-tool-row')).toHaveLength(1);
    expect(within(cards[0]).getByText('Grep')).toBeInTheDocument();
  });

  it('nests child tools from loaded history across assistant messages', () => {
    setupChat(undefined, [
      {
        id: 'a1',
        role: 'assistant',
        text: '',
        createdAt: T0,
        toolCalls: [{ id: 'p1', name: 'invoke_subagent', input: { description: 'Check logs' }, status: 'done' }],
        parts: [{ type: 'tool', toolId: 'p1' }],
      },
      {
        id: 'a2',
        role: 'assistant',
        text: '',
        createdAt: T0,
        toolCalls: [{ id: 'c1', name: 'Read', input: { file_path: 'app.log' }, status: 'done', parentToolUseId: 'p1' }],
        parts: [{ type: 'tool', toolId: 'c1' }],
      },
    ]);
    const cards = screen.getAllByTestId('tool-call-card');
    expect(cards).toHaveLength(1);
    expect(within(cards[0]).getByText('1 tool')).toBeInTheDocument();
    fireEvent.click(within(cards[0]).getByRole('button'));
    expect(within(cards[0]).getByText('app.log')).toBeInTheDocument();
  });

  it('removes the panel when the session is lost, e.g. after a daemon restart', () => {
    const { loseSession } = setupChat([agent({})]);
    expect(screen.getByTestId('activity-panel')).toBeInTheDocument();
    loseSession();
    expect(screen.queryByTestId('activity-panel')).not.toBeInTheDocument();
  });

  it('initialises from the session response, does not add messages, and resets on another chat', () => {
    Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 1024 });
    const { view, ui, emit } = setupChat([agent({})]);
    const header = screen.getByTestId('activity-panel-header');
    expect(header).toHaveAttribute('aria-expanded', 'false');
    expect(header).toHaveTextContent('1 subagent');
    const before = document.querySelectorAll('[data-message-id], .prose').length;
    emit({ type: 'subagents_updated', subagents: [agent({ activity: 'Reading files' })] });
    expect(document.querySelectorAll('[data-message-id], .prose').length).toBe(before);
    fireEvent.click(header);
    expect(screen.getByText('Reading files')).toBeInTheDocument();
    view.rerender(ui('s2', undefined));
    expect(screen.queryByTestId('activity-panel')).not.toBeInTheDocument();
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

describe('chats waiting on a background task', () => {
  const conv = (id: string, over: Partial<ConversationSummary>): ConversationSummary =>
    ({ id, agent: 'claude', cwd: '/a/b', title: `T ${id}`, updatedAt: T0, running: false, ...over }) as ConversationSummary;

  it('labels idle rows in the drawer, and not running ones', () => {
    render(
      <ChatsDrawer
        open
        conversations={[conv('a', { backgroundTasks: 1 }), conv('b', { backgroundTasks: 3 }), conv('c', { backgroundTasks: 2, running: true })]}
        loading={false}
        onClose={() => {}}
        onNewChat={() => {}}
        onOpenConversation={() => {}}
        onRefresh={() => {}}
        onOpenSettings={() => {}}
      />,
    );
    const dot = screen.getByRole('img', { name: 'Waiting on 1 background task' });
    expect(dot).toHaveClass('bg-amber-400');
    expect(dot).not.toHaveClass('animate-pulse');
    expect(screen.getByRole('img', { name: 'Waiting on 3 background tasks' })).toBeInTheDocument();
    expect(screen.queryByRole('img', { name: 'Waiting on 2 background tasks' })).not.toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Running' })).toBeInTheDocument();
  });
});
