import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import { runSlash } from './slashHelpers';
import type { SequencedEvent } from '@tillr/shared';
import type { TillrClient, StreamConnectionStatus, StreamHandlers } from '../src/api/client';
import { ChatScreen } from '../src/screens/ChatScreen';

function createMockClient() {
  let handlers: StreamHandlers | null = null;
  const sendMessage = vi.fn().mockResolvedValue({ ok: true });
  const enqueueMessage = vi.fn().mockImplementation(async (_sid: string, text: string) => ({
    queued: true,
    item: { id: 'q-1', text, createdAt: '2026-12-15T10:00:01Z' },
    queue: [{ id: 'q-1', text, createdAt: '2026-12-15T10:00:01Z' }],
  }));
  const removeQueuedMessage = vi.fn().mockResolvedValue({ removed: true, queue: [] });
  const interruptAndSend = vi.fn().mockResolvedValue({ sent: true, queue: [] });
  const cancelTurn = vi.fn().mockResolvedValue({ cancelled: true });
  const close = vi.fn();

  const client = {
    sendMessage,
    enqueueMessage,
    removeQueuedMessage,
    interruptAndSend,
    cancelTurn,
    connectStream: vi.fn((_sid: string, _since: number, h: StreamHandlers) => {
      handlers = h;
      h.onStatus?.('connected');
      return { close };
    }),
  } as unknown as TillrClient;

  return {
    client,
    sendMessage,
    enqueueMessage,
    removeQueuedMessage,
    interruptAndSend,
    cancelTurn,
    emit: (ev: SequencedEvent) => act(() => handlers?.onEvent(ev)),
    setStatus: (s: StreamConnectionStatus) => act(() => handlers?.onStatus?.(s)),
    triggerSessionLost: () => act(() => handlers?.onSessionLost?.()),
  };
}

describe('ChatScreen', () => {
  it('streams markdown deltas, expands tool cards, renders question chips, and toggles Stop/Send', async () => {
    const mock = createMockClient();

    render(
      <ChatScreen
        client={mock.client}
        sessionId="sess-1"
        agent="claude"
        projectName="shellgui"
        title="Test chat"
        initialMessages={[]}
        onBack={() => {}}
      />,
    );

    // Emit running status + streaming markdown + tool_use + tool_result + question_options
    mock.emit({ seq: 1, timestamp: '2026-12-14T10:00:00Z', event: { type: 'status_change', status: 'running' } });
    expect(screen.getByRole('button', { name: /stop/i })).toBeInTheDocument();
    expect(screen.getByText(/thinking…/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /stop/i }));
    expect(mock.cancelTurn).toHaveBeenCalledWith('sess-1');

    mock.emit({
      seq: 2,
      timestamp: '2026-12-14T10:00:01Z',
      event: { type: 'text_delta', text: 'Here is code:\n```ts\nconst x = 1;\n```' },
    });
    mock.emit({
      seq: 3,
      timestamp: '2026-12-14T10:00:02Z',
      event: { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'src/app.ts' } },
    });
    mock.emit({
      seq: 4,
      timestamp: '2026-12-14T10:00:03Z',
      event: { type: 'tool_result', id: 't1', output: 'export const app = true;' },
    });
    mock.emit({
      seq: 5,
      timestamp: '2026-12-14T10:00:04Z',
      event: {
        type: 'question_options',
        options: [{ label: 'Option A', value: 'Option A' }],
      },
    });
    mock.emit({
      seq: 6,
      timestamp: '2026-12-14T10:00:05Z',
      event: { type: 'turn_complete', conversationId: 'conv-1' },
    });

    // Code block copy button present and not nested inside an outer <pre>
    expect(screen.queryByText(/thinking…/i)).not.toBeInTheDocument();
    const copyBtn = screen.getByRole('button', { name: /copy code/i });
    expect(copyBtn).toBeInTheDocument();
    expect(copyBtn.closest('pre')).toBeNull();
    expect(screen.getByRole('button', { name: /copy response/i })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'More options' }));
    expect(screen.getByRole('button', { name: 'Copy chat' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));

    // Tool card collapsed by default, expands on click
    expect(screen.queryByText('export const app = true;')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Read/i }));
    expect(screen.getByText('export const app = true;')).toBeInTheDocument();

    // Tapping a question option sends it directly
    fireEvent.click(screen.getByRole('button', { name: 'Option A' }));
    expect(mock.sendMessage).toHaveBeenCalledWith('sess-1', 'Option A');

    // Reconnecting banner appears on disconnect
    mock.setStatus('reconnecting');
    expect(screen.getByText(/reconnecting/i)).toBeInTheDocument();
  });

  it('shows quick replies only while idle and retires them when the turn continues', () => {
    const mock = createMockClient();
    render(
      <ChatScreen
        client={mock.client}
        sessionId="sess-1"
        agent="claude"
        projectName="shellgui"
        title="Test chat"
        initialMessages={[]}
        onBack={() => {}}
      />,
    );
    const at = '2026-12-14T10:00:00Z';
    mock.emit({ seq: 1, timestamp: at, event: { type: 'status_change', status: 'running' } });
    mock.emit({ seq: 2, timestamp: at, event: { type: 'text_delta', text: 'Pick one' } });
    mock.emit({
      seq: 3,
      timestamp: at,
      event: { type: 'question_options', options: [{ label: 'Option A', value: 'Option A' }] },
    });
    expect(screen.queryByRole('button', { name: 'Option A' })).not.toBeInTheDocument();
    mock.emit({ seq: 4, timestamp: at, event: { type: 'turn_complete', conversationId: 'c' } });
    mock.emit({ seq: 5, timestamp: at, event: { type: 'status_change', status: 'idle' } });
    expect(screen.getByRole('button', { name: 'Option A' })).toBeInTheDocument();
    mock.emit({ seq: 6, timestamp: at, event: { type: 'question_options', options: [] } });
    expect(screen.queryByRole('button', { name: 'Option A' })).not.toBeInTheDocument();
  });

  it('clears running state and shows banner when daemon restarts (session lost)', () => {
    const mock = createMockClient();

    render(
      <ChatScreen
        client={mock.client}
        sessionId="sess-1"
        agent="agy"
        projectName="shellgui"
        title="Test chat"
        initialMessages={[]}
        onBack={() => {}}
      />,
    );

    mock.emit({ seq: 1, timestamp: '2026-12-14T10:00:00Z', event: { type: 'status_change', status: 'running' } });
    expect(screen.getByRole('button', { name: /stop/i })).toBeInTheDocument();

    mock.triggerSessionLost();
    expect(screen.queryByRole('button', { name: /stop/i })).not.toBeInTheDocument();
    expect(screen.getByText(/daemon restarted/i)).toBeInTheDocument();
  });

  it('deduplicates mid-turn user_message replay even with trailing whitespace or attached image markers', () => {
    const mock = createMockClient();

    render(
      <ChatScreen
        client={mock.client}
        sessionId="sess-1"
        agent="agy"
        projectName="shellgui"
        title="Test chat"
        initialSinceSeq={9}
        initialMessages={[
          {
            id: 'agy-u-1',
            role: 'user',
            text: 'Check this screenshot\n\n[Attached image: /tmp/shot.jpg — inspect this image file with read_file]',
            createdAt: '2026-12-15T08:00:00Z',
          },
          {
            id: 'agy-a-1',
            role: 'assistant',
            text: 'partial output',
            createdAt: '2026-12-15T08:00:01Z',
          },
        ]}
        onBack={() => {}}
      />,
    );

    mock.emit({
      seq: 10,
      timestamp: '2026-12-15T08:00:00Z',
      event: { type: 'user_message', text: 'Check this screenshot  ' },
    });
    mock.emit({
      seq: 11,
      timestamp: '2026-12-15T08:00:02Z',
      event: { type: 'text_delta', text: 'full final reply' },
    });

    expect(screen.getAllByText(/Check this screenshot/)).toHaveLength(1);
    expect(screen.queryByText('partial output')).not.toBeInTheDocument();
    expect(screen.getByText('full final reply')).toBeInTheDocument();
  });

  it('drops every partial assistant entry of the turn replayed on reopen', () => {
    const mock = createMockClient();
    render(
      <ChatScreen
        client={mock.client}
        sessionId="sess-1"
        agent="claude"
        projectName="shellgui"
        title="Test chat"
        initialSinceSeq={41}
        initialMessages={[
          { id: 'u1', role: 'user', text: 'refactor it', createdAt: '2026-12-16T10:00:00Z' },
          { id: 'a1', role: 'assistant', text: 'Looking at the code', createdAt: '2026-12-16T10:00:01Z' },
          { id: 'a2', role: 'assistant', text: 'Half-written summ', createdAt: '2026-12-16T10:00:02Z' },
        ]}
        onBack={() => {}}
      />,
    );
    mock.emit({ seq: 42, timestamp: '2026-12-16T10:00:00Z', event: { type: 'user_message', text: 'refactor it' } });
    mock.emit({ seq: 43, timestamp: '2026-12-16T10:00:01Z', event: { type: 'text_delta', text: 'Full sum' } });
    mock.emit({ seq: 44, timestamp: '2026-12-16T10:00:02Z', event: { type: 'text_delta', text: 'mary' } });

    expect(screen.getAllByText('refactor it')).toHaveLength(1);
    expect(screen.queryByText('Looking at the code')).not.toBeInTheDocument();
    expect(screen.queryByText('Half-written summ')).not.toBeInTheDocument();
    expect(screen.getByText('Full summary')).toBeInTheDocument();
  });

  it('keeps the previous reply when the same request is sent again live', () => {
    const mock = createMockClient();
    render(
      <ChatScreen
        client={mock.client}
        sessionId="sess-1"
        agent="claude"
        projectName="shellgui"
        title="Test chat"
        initialSinceSeq={5}
        initialMessages={[
          { id: 'u1', role: 'user', text: 'continue', createdAt: '2026-12-16T10:00:00Z' },
          { id: 'a1', role: 'assistant', text: 'First answer', createdAt: '2026-12-16T10:00:01Z' },
        ]}
        onBack={() => {}}
      />,
    );
    mock.emit({ seq: 9, timestamp: '2026-12-16T10:01:00Z', event: { type: 'user_message', text: 'continue' } });
    mock.emit({ seq: 10, timestamp: '2026-12-16T10:01:01Z', event: { type: 'text_delta', text: 'Second answer' } });

    expect(screen.getByText('First answer')).toBeInTheDocument();
    expect(screen.getByText('Second answer')).toBeInTheDocument();
    expect(screen.getAllByText('continue')).toHaveLength(2);
  });

  it('queues messages while running and supports auto-dispatch or immediate interrupt send', async () => {
    const mock = createMockClient();

    render(
      <ChatScreen
        client={mock.client}
        sessionId="sess-1"
        agent="agy"
        projectName="shellgui"
        title="Test chat"
        initialMessages={[]}
        onBack={() => {}}
      />,
    );

    mock.emit({ seq: 1, timestamp: '2026-12-15T10:00:00Z', event: { type: 'status_change', status: 'running' } });

    const input = screen.getByPlaceholderText(/queue message/i);
    fireEvent.change(input, { target: { value: 'queued follow-up' } });
    fireEvent.click(screen.getByRole('button', { name: /queue message/i }));

    expect(mock.sendMessage).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(mock.enqueueMessage).toHaveBeenCalledWith('sess-1', 'queued follow-up', undefined);
    });
    expect(screen.getByText(/Queued \(1\)/)).toBeInTheDocument();
    expect(screen.getByText(/queued follow-up/)).toBeInTheDocument();

    // Synced queue_updated from another client (e.g. desktop) updates the list
    mock.emit({
      seq: 2,
      timestamp: '2026-12-15T10:00:02Z',
      event: {
        type: 'queue_updated',
        queue: [
          { id: 'q-1', text: 'queued follow-up', createdAt: '2026-12-15T10:00:01Z' },
          { id: 'q-2', text: 'from desktop', createdAt: '2026-12-15T10:00:02Z' },
        ],
      },
    });
    expect(screen.getByText(/Queued \(2\)/)).toBeInTheDocument();
    expect(screen.getByText(/from desktop/)).toBeInTheDocument();

    // Interrupting is now the explicit "Stop & send" action, per queued item.
    fireEvent.click(screen.getAllByRole('button', { name: 'More send options' })[0]);
    fireEvent.click(screen.getByRole('menuitem', { name: 'Stop & send' }));

    await waitFor(() => {
      expect(mock.interruptAndSend).toHaveBeenCalledWith('sess-1', 'queued follow-up', undefined);
    });
    expect(mock.removeQueuedMessage).toHaveBeenCalledWith('sess-1', 'q-1');
    expect(screen.queryByText(/Queued \(/)).not.toBeInTheDocument();
  });

  it('renders interleaved text blocks and tool calls in chronological order without gluing text', () => {
    const mock = createMockClient();

    render(
      <ChatScreen
        client={mock.client}
        sessionId="sess-1"
        agent="claude"
        projectName="shellgui"
        title="Test chat"
        initialMessages={[]}
        onBack={() => {}}
      />,
    );

    mock.emit({ seq: 1, timestamp: '2026-12-17T10:00:00Z', event: { type: 'text_delta', text: 'First step narration.' } });
    mock.emit({ seq: 2, timestamp: '2026-12-17T10:00:01Z', event: { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'git status' } } });
    mock.emit({ seq: 3, timestamp: '2026-12-17T10:00:02Z', event: { type: 'tool_result', id: 't1', output: 'clean' } });
    mock.emit({ seq: 4, timestamp: '2026-12-17T10:00:03Z', event: { type: 'text_delta', text: 'Second step narration.' } });
    mock.emit({ seq: 5, timestamp: '2026-12-17T10:00:04Z', event: { type: 'turn_complete', conversationId: 'c-1', usage: 'opus 100% | 12K eq' } });

    expect(screen.getByText('opus 100% | 12K eq')).toBeInTheDocument();
    const first = screen.getByText('First step narration.');
    const toolBtn = screen.getByRole('button', { name: /Bash/i });
    const second = screen.getByText('Second step narration.');

    // Chronological DOM order: first text -> Bash tool card -> second text
    expect(first.compareDocumentPosition(toolBtn) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(toolBtn.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('scrolls the message list with ArrowUp/ArrowDown/PageUp/PageDown without hijacking textarea arrows', () => {
    const mock = createMockClient();

    const { container } = render(
      <ChatScreen
        client={mock.client}
        sessionId="sess-1"
        agent="claude"
        projectName="shellgui"
        title="Test chat"
        initialMessages={[
          { id: 'u1', role: 'user', text: 'hello', createdAt: '2026-12-17T10:00:00Z' },
          { id: 'a1', role: 'assistant', text: 'world', createdAt: '2026-12-17T10:00:01Z' },
        ]}
        onBack={() => {}}
      />,
    );

    const scrollEl = container.querySelector('.overflow-y-auto') as HTMLDivElement;
    expect(scrollEl).not.toBeNull();
    Object.defineProperty(scrollEl, 'scrollHeight', { value: 2000, configurable: true });
    Object.defineProperty(scrollEl, 'clientHeight', { value: 500, configurable: true });
    scrollEl.scrollTop = 1000;

    fireEvent.keyDown(window, { key: 'ArrowUp' });
    expect(scrollEl.scrollTop).toBe(936);

    fireEvent.keyDown(window, { key: 'ArrowDown' });
    expect(scrollEl.scrollTop).toBe(1000);

    fireEvent.keyDown(window, { key: 'PageUp' });
    expect(scrollEl.scrollTop).toBe(575);

    fireEvent.keyDown(window, { key: 'PageDown' });
    expect(scrollEl.scrollTop).toBe(1000);

    // ArrowUp inside the composer textarea must not scroll the chat
    const textarea = screen.getByPlaceholderText(/message agent/i);
    fireEvent.keyDown(textarea, { key: 'ArrowUp' });
    expect(scrollEl.scrollTop).toBe(1000);

    // PageUp inside a non-overflowing textarea still scrolls the chat
    fireEvent.keyDown(textarea, { key: 'PageUp' });
    expect(scrollEl.scrollTop).toBe(575);
  });

  it('appends to partial assistant bubble on mid-turn reopen after a replay gap', () => {
    const mock = createMockClient();
    render(
      <ChatScreen
        client={mock.client}
        sessionId="sess-1"
        agent="claude"
        projectName="shellgui"
        title="Test chat"
        initialSinceSeq={50}
        initialMessages={[
          { id: 'u1', role: 'user', text: 'ciao', createdAt: '2026-12-18T10:00:00Z' },
          { id: 'a1', role: 'assistant', text: '...che scr', createdAt: '2026-12-18T10:00:01Z' },
        ]}
        onBack={() => {}}
      />,
    );

    mock.emit({
      seq: 51,
      timestamp: '2026-12-18T10:00:02Z',
      event: { type: 'text_delta', text: 'ivi nella casella' },
    });

    expect(screen.getAllByRole('button', { name: /copy response/i })).toHaveLength(1);
    expect(screen.getByText('...che scrivi nella casella')).toBeInTheDocument();
  });

  it('ignores session_started mid-turn without splitting the assistant bubble', () => {
    const mock = createMockClient();
    render(
      <ChatScreen
        client={mock.client}
        sessionId="sess-1"
        agent="claude"
        projectName="shellgui"
        title="Test chat"
        initialMessages={[]}
        onBack={() => {}}
      />,
    );

    mock.emit({ seq: 1, timestamp: '2026-12-18T10:00:00Z', event: { type: 'status_change', status: 'running' } });
    mock.emit({ seq: 2, timestamp: '2026-12-18T10:00:01Z', event: { type: 'text_delta', text: 'First half ' } });
    mock.emit({
      seq: 3,
      timestamp: '2026-12-18T10:00:02Z',
      event: { type: 'session_started', sessionId: 'sess-1', conversationId: 'conv-1' },
    });
    mock.emit({ seq: 4, timestamp: '2026-12-18T10:00:03Z', event: { type: 'text_delta', text: 'second half' } });

    expect(screen.getAllByRole('button', { name: /copy response/i })).toHaveLength(1);
    expect(screen.getByText('First half second half')).toBeInTheDocument();
  });

  it('does not split the active assistant bubble on duplicate mid-turn user_message while running', () => {
    const mock = createMockClient();
    render(
      <ChatScreen
        client={mock.client}
        sessionId="sess-1"
        agent="claude"
        projectName="shellgui"
        title="Test chat"
        initialMessages={[
          { id: 'u1', role: 'user', text: 'hello', createdAt: '2026-12-18T10:00:00Z' },
        ]}
        onBack={() => {}}
      />,
    );

    mock.emit({ seq: 1, timestamp: '2026-12-18T10:00:00Z', event: { type: 'status_change', status: 'running' } });
    mock.emit({ seq: 2, timestamp: '2026-12-18T10:00:01Z', event: { type: 'text_delta', text: 'Working ' } });
    mock.emit({ seq: 3, timestamp: '2026-12-18T10:00:02Z', event: { type: 'user_message', text: 'hello' } });
    mock.emit({ seq: 4, timestamp: '2026-12-18T10:00:03Z', event: { type: 'text_delta', text: 'on it' } });

    expect(screen.getAllByRole('button', { name: /copy response/i })).toHaveLength(1);
    expect(screen.getByText('Working on it')).toBeInTheDocument();
  });

  it('sends quick command immediately or inserts it into composer draft', async () => {
    const mock = createMockClient();
    render(
      <ChatScreen
        client={mock.client}
        sessionId="sess-1"
        agent="claude"
        projectName="shellgui"
        title="Test chat"
        initialMessages={[]}
        onBack={() => {}}
      />,
    );

    runSlash('usage');
    await waitFor(() => {
      expect(mock.sendMessage).toHaveBeenCalledWith('sess-1', '/usage');
    });

    mock.sendMessage.mockClear();
    runSlash('btw');

    const input = screen.getByPlaceholderText(/message agent/i) as HTMLTextAreaElement;
    expect(input.value).toBe('/btw ');
    expect(mock.sendMessage).not.toHaveBeenCalled();
  });

  it('notifies onInitialPromptConsumed so remounting after visiting Settings does not re-send initialPrompt', async () => {
    const mock = createMockClient();
    let initialPrompt: string | undefined = 'First prompt from NewChatPage';
    const onConsumed = vi.fn(() => {
      initialPrompt = undefined;
    });

    const { unmount } = render(
      <ChatScreen
        client={mock.client}
        sessionId="sess-1"
        agent="claude"
        projectName="shellgui"
        title="Test chat"
        initialMessages={[]}
        initialPrompt={initialPrompt}
        onInitialPromptConsumed={onConsumed}
        onBack={() => {}}
      />,
    );

    await waitFor(() => {
      expect(mock.sendMessage).toHaveBeenCalledTimes(1);
    });
    expect(mock.sendMessage).toHaveBeenCalledWith('sess-1', 'First prompt from NewChatPage');
    expect(onConsumed).toHaveBeenCalledTimes(1);

    // Simulate unmounting ChatScreen while Settings is open, then remounting it.
    unmount();
    render(
      <ChatScreen
        client={mock.client}
        sessionId="sess-1"
        agent="claude"
        projectName="shellgui"
        title="Test chat"
        initialMessages={[]}
        initialPrompt={initialPrompt}
        onInitialPromptConsumed={onConsumed}
        onBack={() => {}}
      />,
    );

    expect(mock.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('settles orphan running tool spinners on status_change idle (cancelled turn)', () => {
    const mock = createMockClient();
    const { container } = render(
      <ChatScreen
        client={mock.client}
        sessionId="sess-1"
        agent="agy"
        projectName="shellgui"
        title="Test chat"
        initialMessages={[]}
        onBack={() => {}}
      />,
    );

    mock.emit({ seq: 1, timestamp: '2026-12-19T10:00:00Z', event: { type: 'status_change', status: 'running' } });
    mock.emit({
      seq: 2,
      timestamp: '2026-12-19T10:00:01Z',
      event: { type: 'tool_use', id: 'task-94', name: 'run_command', input: { CommandLine: 'gh pr create' } },
    });
    expect(container.querySelector('.animate-spin')).not.toBeNull();

    // Cancelled turn emits status_change: idle without turn_complete or tool_result
    mock.emit({ seq: 3, timestamp: '2026-12-19T10:00:02Z', event: { type: 'status_change', status: 'idle' } });
    expect(container.querySelector('.animate-spin')).toBeNull();
    expect(container.querySelector('.text-emerald-400')).not.toBeNull();
  });

  it('settles orphan running tool spinners on earlier assistant messages when turn_complete arrives after a user message', () => {
    const mock = createMockClient();
    const { container } = render(
      <ChatScreen
        client={mock.client}
        sessionId="sess-1"
        agent="agy"
        projectName="shellgui"
        title="Test chat"
        initialMessages={[]}
        onBack={() => {}}
      />,
    );

    mock.emit({ seq: 1, timestamp: '2026-12-19T10:00:00Z', event: { type: 'status_change', status: 'running' } });
    mock.emit({
      seq: 2,
      timestamp: '2026-12-19T10:00:01Z',
      event: { type: 'tool_use', id: 'task-94', name: 'run_command', input: { CommandLine: 'gh pr create' } },
    });
    mock.emit({ seq: 3, timestamp: '2026-12-19T10:00:02Z', event: { type: 'user_message', text: 'follow-up' } });
    expect(container.querySelector('.animate-spin')).not.toBeNull();

    mock.emit({ seq: 4, timestamp: '2026-12-19T10:00:03Z', event: { type: 'turn_complete', conversationId: 'c-1' } });
    expect(container.querySelector('.animate-spin')).toBeNull();
    expect(container.querySelector('.text-emerald-400')).not.toBeNull();
  });

  it('settles orphan running tool spinners as error on error event', () => {
    const mock = createMockClient();
    const { container } = render(
      <ChatScreen
        client={mock.client}
        sessionId="sess-1"
        agent="agy"
        projectName="shellgui"
        title="Test chat"
        initialMessages={[]}
        onBack={() => {}}
      />,
    );

    mock.emit({ seq: 1, timestamp: '2026-12-19T10:00:00Z', event: { type: 'status_change', status: 'running' } });
    mock.emit({
      seq: 2,
      timestamp: '2026-12-19T10:00:01Z',
      event: { type: 'tool_use', id: 'task-94', name: 'run_command', input: { CommandLine: 'gh pr create' } },
    });
    expect(container.querySelector('.animate-spin')).not.toBeNull();

    mock.emit({ seq: 3, timestamp: '2026-12-19T10:00:02Z', event: { type: 'error', message: 'Process crashed' } });
    expect(container.querySelector('.animate-spin')).toBeNull();
    expect(container.querySelector('.text-red-400')).not.toBeNull();
  });

  it('settles orphan running tool spinners when daemon restarts (session lost)', () => {
    const mock = createMockClient();
    const { container } = render(
      <ChatScreen
        client={mock.client}
        sessionId="sess-1"
        agent="agy"
        projectName="shellgui"
        title="Test chat"
        initialMessages={[]}
        onBack={() => {}}
      />,
    );

    mock.emit({ seq: 1, timestamp: '2026-12-19T10:00:00Z', event: { type: 'status_change', status: 'running' } });
    mock.emit({
      seq: 2,
      timestamp: '2026-12-19T10:00:01Z',
      event: { type: 'tool_use', id: 'task-94', name: 'run_command', input: { CommandLine: 'gh pr create' } },
    });
    expect(container.querySelector('.animate-spin')).not.toBeNull();

    mock.triggerSessionLost();
    expect(container.querySelector('.animate-spin')).toBeNull();
    expect(container.querySelector('.text-emerald-400')).not.toBeNull();
  });

  it('attaches late tool_result to an earlier assistant message without creating an empty bubble', () => {
    const mock = createMockClient();
    const { container } = render(
      <ChatScreen
        client={mock.client}
        sessionId="sess-1"
        agent="agy"
        projectName="shellgui"
        title="Test chat"
        initialMessages={[]}
        onBack={() => {}}
      />,
    );

    mock.emit({ seq: 1, timestamp: '2026-12-19T10:00:00Z', event: { type: 'status_change', status: 'running' } });
    mock.emit({
      seq: 2,
      timestamp: '2026-12-19T10:00:01Z',
      event: { type: 'tool_use', id: 'task-94', name: 'run_command', input: { CommandLine: 'gh pr create' } },
    });
    mock.emit({ seq: 3, timestamp: '2026-12-19T10:00:02Z', event: { type: 'user_message', text: 'status?' } });
    mock.emit({
      seq: 4,
      timestamp: '2026-12-19T10:00:03Z',
      event: { type: 'tool_result', id: 'task-94', output: 'https://github.com/org/repo/pull/18' },
    });

    expect(container.querySelector('.animate-spin:not([data-testid="thinking-spinner"])')).toBeNull();
    fireEvent.click(screen.getByText('run_command'));
    expect(screen.getByText('https://github.com/org/repo/pull/18')).toBeInTheDocument();
  });
});
