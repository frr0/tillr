import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { SequencedEvent } from '@tillr/shared';
import type { TillrClient, StreamHandlers } from '../src/api/client';
import { ChatScreen } from '../src/screens/ChatScreen';

let dateSpy: { mockRestore: () => void } | null = null;

afterEach(() => {
  dateSpy?.mockRestore();
  dateSpy = null;
});

/** Moves the clock past the question arm delay so taps are accepted. */
function skipQuestionArmDelay() {
  dateSpy?.mockRestore();
  const real = Date.now();
  dateSpy = vi.spyOn(Date, 'now').mockReturnValue(real + 1000);
}

function setup(resolveImpl?: (...args: unknown[]) => Promise<unknown>) {
  let handlers: StreamHandlers | null = null;
  const resolveMcpRequest = vi.fn(resolveImpl ?? (async () => ({ ok: true })));
  const client = {
    resolveMcpRequest,
    connectStream: vi.fn((_sessionId: string, _since: number, streamHandlers: StreamHandlers) => {
      handlers = streamHandlers;
      streamHandlers.onStatus?.('connected');
      return { close: vi.fn() };
    }),
  } as unknown as TillrClient;

  const { container } = render(
    <ChatScreen
      client={client}
      sessionId="session-1"
      agent="claude"
      projectName="project"
      title="Test chat"
      initialMessages={[]}
      onBack={() => {}}
    />,
  );

  const emit = (seq: number, event: SequencedEvent['event']) =>
    act(() => handlers?.onEvent({ seq, timestamp: `2026-12-20T10:00:0${seq}Z`, event }));
  return {
    container,
    emit,
    resolveMcpRequest,
    loseSession: () => act(() => handlers?.onSessionLost?.()),
  };
}

const approval = (requestId = 'approval-1', sessionGrantable = true) => ({
  type: 'approval_requested' as const,
  requestId,
  action: 'write_file',
  details: 'Policy requires approval',
  tool: 'Write',
  sessionGrantable,
});

describe('approval requests', () => {
  it('shows an approval card and hides session approval when it is not grantable', () => {
    const { emit } = setup();
    emit(1, { ...approval('approval-1', false), preview: 'rm -rf build' });

    expect(screen.getByTestId('approval-card')).toBeInTheDocument();
    expect(screen.getByText('rm -rf build')).toBeInTheDocument();
    expect(screen.getByText('🔐 Permission request · Write')).toBeInTheDocument();
    expect(screen.getByText('Policy requires approval')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Deny' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Allow once' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Allow session' })).not.toBeInTheDocument();
  });

  it.each([
    ['Deny', { decision: 'deny' }],
    ['Allow once', { decision: 'approve' }],
    ['Allow session', { decision: 'approve_session' }],
  ] as const)('%s posts the matching decision', async (label, body) => {
    const { emit, resolveMcpRequest } = setup();
    emit(1, approval());

    fireEvent.click(screen.getByRole('button', { name: label }));
    await waitFor(() =>
      expect(resolveMcpRequest).toHaveBeenCalledWith('session-1', 'approval-1', body),
    );
  });

  it('closes the card when another client already resolved the request', async () => {
    const notFound = Object.assign(new Error('not found'), { status: 404 });
    const { emit, resolveMcpRequest } = setup(async () => {
      throw notFound;
    });
    emit(1, approval());
    fireEvent.click(screen.getByRole('button', { name: 'Allow once' }));

    await waitFor(() => expect(resolveMcpRequest).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByTestId('approval-card')).not.toBeInTheDocument());
  });

  it('removes a resolved approval and adds one compact summary row', () => {
    const { emit } = setup();
    emit(1, approval());
    emit(2, {
      type: 'mcp_request_resolved',
      requestId: 'approval-1',
      outcome: 'approved',
      scope: 'session',
    });

    expect(screen.queryByTestId('approval-card')).not.toBeInTheDocument();
    expect(screen.getByText('✓ Write allowed for session')).toBeInTheDocument();
    emit(3, {
      type: 'mcp_request_resolved',
      requestId: 'approval-1',
      outcome: 'approved',
      scope: 'session',
    });
    expect(screen.getAllByText('✓ Write allowed for session')).toHaveLength(1);
  });

  it.each([
    [{ outcome: 'approved', scope: 'once' }, '✓ Write allowed once'],
    [{ outcome: 'denied' }, '✗ Write denied'],
    [{ outcome: 'timeout' }, '⌛ Write timed out'],
    [{ outcome: 'cancelled' }, 'Write request cancelled'],
  ] as const)('summarizes the %s resolution', (resolution, summary) => {
    const { emit } = setup();
    emit(1, approval());
    emit(2, { type: 'mcp_request_resolved', requestId: 'approval-1', ...resolution });

    expect(screen.getByTestId('approval-summary')).toHaveTextContent(summary);
  });

  it('shows a question card and answers with an option', async () => {
    const { emit, resolveMcpRequest } = setup();
    emit(1, { type: 'user_question', requestId: 'q1', question: 'Choose an option?', options: ['Alpha', 'Beta'] });
    skipQuestionArmDelay();

    expect(screen.getByTestId('question-card')).toBeInTheDocument();
    expect(screen.getByText('❓ Question from the agent')).toBeInTheDocument();
    expect(screen.getByText('Choose an option?')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Beta' }));
    await waitFor(() => expect(resolveMcpRequest).toHaveBeenCalledWith('session-1', 'q1', { answer: 'Beta' }));
  });

  it('sends a free-text answer', async () => {
    const { emit, resolveMcpRequest } = setup();
    emit(1, { type: 'user_question', requestId: 'q1', question: 'Name?' });
    skipQuestionArmDelay();

    expect(screen.getByRole('button', { name: 'Send answer' })).toBeDisabled();
    fireEvent.change(screen.getByPlaceholderText('Other answer…'), { target: { value: ' custom ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send answer' }));
    await waitFor(() => expect(resolveMcpRequest).toHaveBeenCalledWith('session-1', 'q1', { answer: 'custom' }));
  });

  it('dismisses the question card on mcp_request_resolved', () => {
    const { emit } = setup();
    emit(1, { type: 'user_question', requestId: 'q1', question: 'Name?' });
    emit(2, { type: 'mcp_request_resolved', requestId: 'q1', outcome: 'answered', answer: 'x' });

    expect(screen.queryByTestId('question-card')).not.toBeInTheDocument();
  });

  it('clears pending questions when the session is lost', () => {
    const { emit, loseSession } = setup();
    emit(1, { type: 'user_question', requestId: 'q1', question: 'Name?' });
    loseSession();

    expect(screen.queryByTestId('question-card')).not.toBeInTheDocument();
  });

  it('does not post a second answer after a successful one', async () => {
    const { emit, resolveMcpRequest } = setup();
    emit(1, { type: 'user_question', requestId: 'q1', question: 'Name?', options: ['Yes'] });
    skipQuestionArmDelay();
    const button = screen.getByRole('button', { name: 'Yes' });
    fireEvent.click(button);
    await waitFor(() => expect(resolveMcpRequest).toHaveBeenCalledTimes(1));
    fireEvent.click(button);
    expect(resolveMcpRequest).toHaveBeenCalledTimes(1);
  });

  it('closes the question card when the answer returns 404', async () => {
    const { emit } = setup(async () => {
      throw Object.assign(new Error('HTTP 404'), { status: 404 });
    });
    emit(1, { type: 'user_question', requestId: 'q1', question: 'Name?', options: ['Yes'] });
    skipQuestionArmDelay();
    fireEvent.click(screen.getByRole('button', { name: 'Yes' }));

    await waitFor(() => expect(screen.queryByTestId('question-card')).not.toBeInTheDocument());
  });

  it('ignores resolutions for requests that are not approvals', () => {
    const { emit } = setup();
    emit(1, {
      type: 'mcp_request_resolved',
      requestId: 'unknown',
      outcome: 'denied',
    });

    expect(screen.queryByTestId('approval-card')).not.toBeInTheDocument();
    expect(screen.queryByText(/denied/)).not.toBeInTheDocument();
  });

  it('shows the oldest pending request first and reports the pending count', () => {
    const { emit } = setup();
    emit(1, approval('first'));
    emit(2, { ...approval('second'), details: 'Second request details' });

    expect(screen.getByText('1 of 2')).toBeInTheDocument();
    expect(screen.getByText('🔐 Permission request · Write')).toBeInTheDocument();
    emit(3, {
      type: 'mcp_request_resolved',
      requestId: 'first',
      outcome: 'denied',
    });
    expect(screen.queryByText('1 of 2')).not.toBeInTheDocument();
    expect(screen.getByTestId('approval-card')).toHaveTextContent('Second request details');
  });

  it('shows a resolution error and re-enables actions after a failed POST', async () => {
    const { emit } = setup(async () => {
      throw new Error('offline');
    });
    emit(1, approval());
    const button = screen.getByRole('button', { name: 'Allow once' });
    fireEvent.click(button);

    expect(await screen.findByRole('alert')).toHaveTextContent('offline');
    expect(button).not.toBeDisabled();
  });

  it('resets error and busy state when the next queued approval is shown', async () => {
    const { emit } = setup(async () => {
      throw new Error('offline');
    });
    emit(1, { ...approval('first'), details: 'First request' });
    emit(2, { ...approval('second'), details: 'Second request' });
    fireEvent.click(screen.getByRole('button', { name: 'Allow once' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('offline');

    emit(3, {
      type: 'mcp_request_resolved',
      requestId: 'first',
      outcome: 'denied',
    });

    expect(screen.getByTestId('approval-card')).toHaveTextContent('Second request');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Allow once' })).not.toBeDisabled();
  });

  it('keeps approval summaries chronological before later messages and the Thinking indicator', () => {
    const { container, emit } = setup();
    emit(1, { type: 'status_change', status: 'running' });
    emit(2, approval());
    emit(3, {
      type: 'mcp_request_resolved',
      requestId: 'approval-1',
      outcome: 'approved',
      scope: 'once',
    });
    emit(4, { type: 'user_message', text: 'Later message' });

    const children = Array.from(container.querySelector('.space-y-5')!.children);
    const summaryIndex = children.findIndex((child) => child.matches('[data-testid="approval-summary"]'));
    const laterMessageIndex = children.findIndex((child) => child.textContent?.includes('Later message'));
    const thinkingIndex = children.findIndex((child) => child.textContent?.includes('Thinking…'));
    expect(summaryIndex).toBeGreaterThanOrEqual(0);
    expect(summaryIndex).toBeLessThan(laterMessageIndex);
    expect(summaryIndex).toBeLessThan(thinkingIndex);
  });

  it('clears pending approvals when the session is lost', () => {
    const { emit, loseSession } = setup();
    emit(1, approval());
    expect(screen.getByTestId('approval-card')).toBeInTheDocument();

    loseSession();

    expect(screen.queryByTestId('approval-card')).not.toBeInTheDocument();
  });
});
