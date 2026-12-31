import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  createSession: vi.fn(async (req: { agent: string; cwd: string }) => ({
    sessionId: `session-${req.agent}`,
    agent: req.agent,
    cwd: req.cwd,
  })),
}));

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
        if (name === 'createSession') return mocks.createSession;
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

vi.mock('../src/screens/ChatScreen', () => ({
  ChatScreen: ({ onHandoff }: { onHandoff: (agent: string, prompt: string) => Promise<void> }) => (
    <button type="button" onClick={() => void onHandoff('claude', 'prompt')}>
      hand off
    </button>
  ),
}));

import { App } from '../src/App';

describe('App quick carry-over', () => {
  it('creates the new session in the same folder, linked to the source session', async () => {
    render(<App />);
    fireEvent.click((await screen.findAllByRole('button', { name: 'start chat' }))[0]);
    fireEvent.click(await screen.findByRole('button', { name: 'hand off' }));
    await waitFor(() => expect(mocks.createSession).toHaveBeenCalledTimes(2));
    expect(mocks.createSession).toHaveBeenLastCalledWith({
      agent: 'claude',
      cwd: '/repo',
      handoffFromSessionId: 'session-claude',
    });
  });
});
