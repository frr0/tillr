import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within, act } from '@testing-library/react';
import type { ChatMessage } from '@shellgui/shared';
import type { ShellGuiClient } from '../src/api/client';
import { ChatScreen } from '../src/screens/ChatScreen';
import { HelmWordmark } from '../src/components/HelmLogo';

vi.mock('../src/components/QuickTerminalSheet', () => ({
  QuickTerminalSheet: () => <div role="dialog" aria-label="Terminal sheet" tabIndex={-1} />,
}));

const client = {
  connectStream: vi.fn(() => ({ close: vi.fn() })),
  listModels: vi.fn().mockResolvedValue({ agent: 'claude', models: [] }),
  updateSession: vi.fn(),
} as unknown as ShellGuiClient;

const msgs = [
  { id: '1', role: 'user', text: 'hello' },
  { id: '2', role: 'assistant', text: 'hi there' },
] as unknown as ChatMessage[];

const quota = { fiveHourRemaining: 42, weeklyRemaining: 77, updatedAt: '2026-12-14T10:00:00Z' };

function renderChat(props: Record<string, unknown> = {}) {
  return render(
    <ChatScreen
      client={client}
      sessionId="s1"
      agent="claude"
      cwd="/p/app"
      projectName="app"
      title="Chat"
      initialMessages={msgs}
      onBack={() => {}}
      {...props}
    />,
  );
}

const openMenu = () => fireEvent.click(screen.getByRole('button', { name: 'More options' }));
const rowNames = () =>
  within(screen.getByRole('dialog', { name: 'Chat options' }))
    .getAllByRole('button')
    .map((b) => b.textContent?.trim())
    .filter((t) => t && t !== '');

describe('HelmWordmark', () => {
  it('is named "Helm" (not "elm") and renders the mark in place of the H', () => {
    render(<HelmWordmark />);
    expect(screen.getByRole('img', { name: 'Helm' })).toBeInTheDocument();
    expect(screen.queryByText('Helm')).not.toBeInTheDocument();
    expect(screen.getByText('elm')).toBeInTheDocument();
  });
});

describe('ChatScreen overflow menu', () => {
  it('has a single touch-friendly More options button and no loose header actions', () => {
    renderChat({ onHandoff: vi.fn(), onNewChatHere: vi.fn(), quota });
    const more = screen.getByRole('button', { name: 'More options' });
    expect(more).toHaveAttribute('aria-haspopup', 'dialog');
    expect(more.className).toContain('w-10');
    expect(screen.queryByRole('button', { name: 'Open terminal' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Copy full conversation' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'New chat here' })).not.toBeInTheDocument();
  });

  it('lists Usage, Copy chat, Continue with, New chat here, Terminal in order', () => {
    renderChat({ onHandoff: vi.fn(), onNewChatHere: vi.fn(), quota });
    openMenu();
    const names = rowNames();
    expect(names[0]).toMatch(/^Usage/);
    expect(names.slice(1)).toEqual(['Copy chat', 'Continue with…', 'New chat here', 'Terminal']);
  });

  it('hides rows whose conditions are not met', () => {
    renderChat({ initialMessages: [], agent: 'opencode', quota });
    openMenu();
    expect(rowNames()).toEqual(['Terminal']);
  });

  it('shows the usage percentages and opens the details sheet', () => {
    renderChat({ quota });
    openMenu();
    const dialog = screen.getByRole('dialog', { name: 'Chat options' });
    expect(within(dialog).getByText(/5h 42%/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: /Usage/ }));
    expect(screen.queryByRole('dialog', { name: 'Chat options' })).not.toBeInTheDocument();
    const usage = screen.getByRole('dialog', { name: 'Usage' });
    expect(within(usage).getByText('42%')).toBeInTheDocument();
    expect(within(usage).getByText('77%')).toBeInTheDocument();
  });

  it('closes the menu and opens the terminal sheet', () => {
    renderChat();
    openMenu();
    fireEvent.click(screen.getByRole('button', { name: 'Terminal' }));
    expect(screen.queryByRole('dialog', { name: 'Chat options' })).not.toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it('triggers new chat here from the menu', () => {
    const onNewChatHere = vi.fn().mockResolvedValue(undefined);
    renderChat({ onNewChatHere });
    openMenu();
    fireEvent.click(screen.getByRole('button', { name: 'New chat here' }));
    expect(onNewChatHere).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog', { name: 'Chat options' })).not.toBeInTheDocument();
  });

  it('renders a New chat button inside the composer (not in the header) and invokes onNewChat', () => {
    const onNewChat = vi.fn();
    renderChat({ onOpenDrawer: vi.fn(), onNewChat });
    const header = screen.getByRole('button', { name: /open chats/i }).closest('header')!;
    expect(within(header).queryByRole('button', { name: /^new chat$/i })).not.toBeInTheDocument();
    const newChatBtn = screen.getByRole('button', { name: /^new chat$/i });
    const send = screen.getByRole('button', { name: 'Send' });
    const box = send.closest('.rounded-\\[29px\\]')!;
    expect(box).toContainElement(newChatBtn);
    fireEvent.click(newChatBtn);
    expect(onNewChat).toHaveBeenCalledTimes(1);
  });

  it('copies the chat and shows Copied feedback in the menu', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    renderChat();
    openMenu();
    fireEvent.click(screen.getByRole('button', { name: 'Copy chat' }));
    expect(await screen.findByText('Copied')).toBeInTheDocument();
  });

  it('hands over to the next sheet without the menu lingering or reacting to Escape', () => {
    renderChat();
    openMenu();
    fireEvent.click(screen.getByRole('button', { name: 'Terminal' }));
    expect(screen.queryByRole('dialog', { name: 'Chat options' })).not.toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Terminal sheet' })).toBeInTheDocument();
    // Escape must not throw or reopen anything once the menu is gone.
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Chat options' })).not.toBeInTheDocument();
  });
});

describe('ChatScreen composer footer', () => {
  it('shows project and agent as non-interactive chips and the settings as buttons', () => {
    renderChat();
    expect(screen.getByRole('img', { name: 'Agent: claude' })).toBeInTheDocument();
    expect(screen.getByTitle('app')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /app/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Agent/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Model:/ })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Options' })).toBeEnabled();
    // Controls live inside the composer box, no separate bar above it.
    const send = screen.getByRole('button', { name: 'Send' });
    const box = send.closest('.rounded-\\[29px\\]');
    expect(box).not.toBeNull();
    expect(within(box as HTMLElement).getByRole('button', { name: /^Model:/ })).toBeInTheDocument();
  });

  it('locks Model and Options while a turn is running', async () => {
    let handlers: { onEvent: (e: unknown) => void; onStatus?: (s: string) => void } | null = null;
    const c = {
      ...client,
      connectStream: vi.fn((_s: string, _n: number, h: typeof handlers) => {
        handlers = h;
        return { close: vi.fn() };
      }),
    } as unknown as ShellGuiClient;
    renderChat({ client: c });
    expect(screen.getByRole('button', { name: /^Model:/ })).toBeEnabled();
    act(() =>
      handlers?.onEvent({
        seq: 1,
        timestamp: '2026-12-14T10:00:00Z',
        event: { type: 'status_change', status: 'running' },
      }),
    );
    expect(screen.getByRole('button', { name: /^Model:/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Options' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument();
  });
});
