import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import type { ShellGuiClient } from '../src/api/client';
import { ChatScreen } from '../src/screens/ChatScreen';

const client = {
  connectStream: vi.fn(() => ({ close: vi.fn() })),
} as unknown as ShellGuiClient;

describe('New chat here', () => {
  it('starts once per tap, and shows the error and re-enables the button on failure', async () => {
    let fail: (err: Error) => void = () => {};
    const onNewChatHere = vi.fn(() => new Promise<void>((_, reject) => (fail = reject)));
    render(
      <ChatScreen
        client={client}
        sessionId="s1"
        agent="claude"
        cwd="/p/app"
        projectName="app"
        title="Chat"
        initialMessages={[]}
        onBack={() => {}}
        onNewChatHere={onNewChatHere}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'More options' }));
    fireEvent.click(screen.getByRole('button', { name: 'New chat here' }));
    // The menu closes on selection, so a second tap cannot start another chat.
    expect(screen.queryByRole('button', { name: 'New chat here' })).not.toBeInTheDocument();
    expect(onNewChatHere).toHaveBeenCalledTimes(1);

    fail(new Error('too many sessions'));
    expect(await screen.findByText('too many sessions')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'More options' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'New chat here' })).toBeEnabled());
  });
});
