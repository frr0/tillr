import { fireEvent, render, screen } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/store/connectionStore', () => ({
  loadConnectionConfig: vi.fn(async () => ({ host: '127.0.0.1', port: 7331, token: 'secret' })),
  saveConnectionConfig: vi.fn(async () => {}),
}));

vi.mock('../src/api/client', () => {
  const results: Record<string, unknown> = { listConversations: [], listProjects: [], listSchedules: [] };
  const client = new Proxy(
    {},
    {
      get: (_t, name: string) => {
        if (name === 'then') return undefined;
        if (name === 'createSession') {
          return async (req: { agent: string; cwd: string }) => ({ sessionId: 'source', ...req });
        }
        if (name.startsWith('connect')) return () => ({ close: () => {} });
        return async () => results[name] ?? {};
      },
    },
  );
  return { TillrClient: vi.fn(() => client) };
});

vi.mock('../src/screens/NewChatPage', () => ({
  NewChatPage: ({ onStartChat }: { onStartChat: (req: { agent: string; cwd: string }) => void }) => (
    <button type="button" onClick={() => onStartChat({ agent: 'claude', cwd: '/repo' })}>
      start chat
    </button>
  ),
}));

vi.mock('../src/screens/SetupScreen', () => ({
  SetupScreen: ({ onClose }: { onClose?: () => void }) => (
    <button type="button" onClick={onClose}>
      close settings
    </button>
  ),
}));

// The real ChatScreen, plus buttons for the two App callbacks the test drives.
vi.mock('../src/screens/ChatScreen', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/screens/ChatScreen')>();
  return {
    ...actual,
    ChatScreen: (props: ComponentProps<typeof actual.ChatScreen>) => (
      <>
        <button
          type="button"
          onClick={() =>
            props.onHandoffCompleted?.({
              newSessionId: 'target',
              agent: 'claude',
              notePath: '/repo/handoff.md',
            })
          }
        >
          complete handoff
        </button>
        <button type="button" onClick={() => props.onOpenSettings?.()}>
          open settings
        </button>
        <actual.ChatScreen {...props} />
      </>
    ),
  };
});

import { App } from '../src/App';

const NOTICE = 'Handoff note saved to /repo/handoff.md';

async function openHandedOffChat() {
  render(<App />);
  fireEvent.click((await screen.findAllByRole('button', { name: 'start chat' }))[0]);
  fireEvent.click(await screen.findByRole('button', { name: 'complete handoff' }));
  await screen.findByText(NOTICE);
}

async function reopenFromSettings() {
  fireEvent.click(screen.getByRole('button', { name: 'open settings' }));
  fireEvent.click(await screen.findByRole('button', { name: 'close settings' }));
  await screen.findByRole('button', { name: 'open settings' });
}

describe('App handoff notice', () => {
  it('stays dismissed after returning from Settings', async () => {
    await openHandedOffChat();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
    await reopenFromSettings();
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
  });

  it('is still there after returning from Settings when not dismissed', async () => {
    await openHandedOffChat();
    await reopenFromSettings();
    expect(screen.getByText(NOTICE)).toBeInTheDocument();
  });
});
