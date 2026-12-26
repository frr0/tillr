import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import type { SequencedEvent, SessionBrowserStatus } from '@tillr/shared';
import type { StreamHandlers, TillrClient } from '../src/api/client';
import { ChatScreen } from '../src/screens/ChatScreen';
import { ApprovalCard } from '../src/components/ApprovalCard';
import { runSlash } from './slashHelpers';

const status = (over: Partial<SessionBrowserStatus> = {}): SessionBrowserStatus => ({
  available: true,
  enabled: false,
  connected: true,
  approvalsRequired: false,
  ...over,
});
const on = (over: Partial<SessionBrowserStatus> = {}) =>
  status({ enabled: true, approvalsRequired: true, ...over });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

async function setup(
  get: (id: string) => Promise<SessionBrowserStatus> = async () => status(),
  put: (id: string, enabled: boolean) => Promise<SessionBrowserStatus> = async (_id, enabled) =>
    status({ enabled }),
) {
  const handlers = new Map<string, StreamHandlers>();
  const client = {
    getSessionBrowser: vi.fn(get),
    setSessionBrowser: vi.fn(put),
    updateSession: vi.fn(),
    listModels: vi.fn().mockResolvedValue({ agent: 'claude', models: [] }),
    connectStream: vi.fn((id: string, _since: number, h: StreamHandlers) => {
      handlers.set(id, h);
      return { close: vi.fn() };
    }),
  } as unknown as TillrClient;
  const screenFor = (sessionId: string) => (
    <ChatScreen
      client={client}
      sessionId={sessionId}
      agent="claude"
      projectName="project"
      title="Test chat"
      initialMessages={[]}
      onBack={() => {}}
    />
  );
  const view = render(screenFor('a'));
  await act(async () => {});
  let seq = 0;
  return {
    client,
    handlers,
    live: (browser: SessionBrowserStatus, id = 'a') => {
      const event: SequencedEvent['event'] = { type: 'browser_status', browser };
      act(() => handlers.get(id)!.onEvent({ seq: ++seq, timestamp: '2026-12-26T10:00:00Z', event }));
    },
    switchTo: async (id: string) => {
      view.rerender(screenFor(id));
      await act(async () => {});
    },
  };
}

const bar = () => screen.queryByRole('region', { name: 'Browser status' });
const openOptions = async () => {
  runSlash('options');
  await act(async () => {});
};
const toggle = () => screen.getByRole('switch', { name: 'Browser' });

describe('Browser grant', () => {
  it('applies the switch at once through setSessionBrowser', async () => {
    const { client } = await setup(undefined, async () => on({ connected: false }));
    await openOptions();
    expect(screen.getByText('Chrome connected')).toBeInTheDocument();
    expect(toggle()).toHaveAttribute('aria-checked', 'false');
    await act(async () => void fireEvent.click(toggle()));
    expect(client.setSessionBrowser).toHaveBeenCalledWith('a', true);
    expect(client.updateSession).not.toHaveBeenCalled();
    expect(toggle()).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByText('This chat runs with approvals.')).toBeInTheDocument();
    expect(within(bar()!).getByText('Chrome not connected')).toBeInTheDocument();
  });

  it('is disabled with the reason when unavailable', async () => {
    await setup(async () => status({ available: false, unavailableReason: 'No approvals here.' }));
    await openOptions();
    expect(toggle()).toBeDisabled();
    expect(screen.getByText('No approvals here.')).toBeInTheDocument();
  });

  it('shows the server error and keeps the server state when the change fails', async () => {
    await setup(async () => on(), async () => Promise.reject(new Error('could not save')));
    await openOptions();
    await act(async () => void fireEvent.click(toggle()));
    expect(toggle()).toHaveAttribute('aria-checked', 'true');
    expect(screen.getAllByText('could not save').length).toBeGreaterThan(0);
  });

  it('shows the active bar and allows retrying a failed Stop', async () => {
    let fail = true;
    const { client, live } = await setup(undefined, async () => {
      if (fail) throw new Error('stop failed');
      return status();
    });
    client.getSessionBrowser = vi.fn(async () => on({ active: { site: null } }));
    live(on({ active: { site: null } }));
    expect(within(bar()!).getByText('Browser active')).toBeInTheDocument();
    live(on({ active: { site: 'example.com' } }));
    expect(within(bar()!).getByText('Browser: example.com')).toBeInTheDocument();
    const stop = () => screen.getByRole('button', { name: 'Stop browser control' });
    await act(async () => void fireEvent.click(stop()));
    expect(within(bar()!).getByRole('alert')).toHaveTextContent('stop failed');
    fail = false;
    await act(async () => void fireEvent.click(stop()));
    expect(client.setSessionBrowser).toHaveBeenLastCalledWith('a', false);
    expect(bar()).not.toBeInTheDocument();
  });

  it('shows the waiting notice from a live event and re-reads after a reconnect', async () => {
    let current = status();
    const { live, handlers } = await setup(async () => current);
    expect(bar()).not.toBeInTheDocument();
    live(on({ waitingForSite: 'example.com' }));
    expect(screen.getByText('Click Allow in Chrome on the computer to open example.com.')).toBeInTheDocument();
    current = on({ active: { site: 'other.test' } });
    await act(async () => handlers.get('a')!.onStatus!('connected'));
    expect(within(bar()!).getByText('Browser: other.test')).toBeInTheDocument();
  });

  it('ignores a slow GET older than a live event', async () => {
    const slow = deferred<SessionBrowserStatus>();
    const { live } = await setup(() => slow.promise);
    live(on({ active: { site: 'new.test' } }));
    await act(async () => slow.resolve(status()));
    expect(within(bar()!).getByText('Browser: new.test')).toBeInTheDocument();
  });

  it('does not leak a slow answer into another chat', async () => {
    const slow = deferred<SessionBrowserStatus>();
    const { switchTo } = await setup((id) => (id === 'a' ? slow.promise : Promise.resolve(status())));
    await switchTo('b');
    await act(async () => slow.resolve(on({ active: { site: 'a.test' } })));
    expect(bar()).not.toBeInTheDocument();
  });

  it('keeps browser confirmations readable', () => {
    render(
      <ApprovalCard
        request={{
          type: 'approval_requested',
          requestId: 'r',
          action: 'Type into "Search" on example.com',
          details: 'Text: hello\nSubmit: no',
          tool: 'browser_type',
          sessionGrantable: true,
          timestamp: '',
          seq: 1,
        }}
        position={1}
        total={1}
        onResolve={async () => {}}
        onNotFound={() => {}}
      />,
    );
    expect(screen.getByText('Type into "Search" on example.com')).toBeInTheDocument();
    expect(screen.getByText(/Text: hello/).className).toContain('whitespace-pre-wrap');
    expect(screen.getByRole('button', { name: 'Allow on this site' })).toBeInTheDocument();
  });
});
