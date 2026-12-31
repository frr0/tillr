import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within, act } from '@testing-library/react';
import { runSlash } from './slashHelpers';
import type { ChatMessage } from '@tillr/shared';
import type { TillrClient } from '../src/api/client';
import { ChatScreen } from '../src/screens/ChatScreen';
import { TillrWordmark } from '../src/components/TillrLogo';

vi.mock('../src/components/QuickTerminalSheet', () => ({
  QuickTerminalSheet: () => <div role="dialog" aria-label="Terminal sheet" tabIndex={-1} />,
}));

const client = {
  connectStream: vi.fn(() => ({ close: vi.fn() })),
  listModels: vi.fn().mockResolvedValue({ agent: 'claude', models: [] }),
  updateSession: vi.fn(),
} as unknown as TillrClient;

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

describe('TillrWordmark', () => {
  it('is named "tillr" and renders the geometric SVG wordmark', () => {
    const { container } = render(<TillrWordmark />);
    expect(screen.getByRole('img', { name: 'tillr' })).toBeInTheDocument();
    expect(screen.queryByText('tillr')).not.toBeInTheDocument();
    expect(container.querySelectorAll('svg rect')).toHaveLength(7);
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

  it('lists Usage, Handoff, New chat here, a divider, Copy chat, Options, Terminal in order', () => {
    renderChat({ onHandoff: vi.fn(), onNewChatHere: vi.fn(), quota });
    openMenu();
    const names = rowNames();
    expect(names[0]).toMatch(/^Usage/);
    expect(names.slice(1)).toEqual(['Handoff…', 'New chat here', 'Copy chat', 'Options', 'Terminal']);
    const divider = screen.getByRole('separator');
    expect(divider.previousElementSibling).toHaveTextContent('New chat here');
    expect(divider.nextElementSibling).toHaveTextContent('Copy chat');
  });

  it('hides rows whose conditions are not met', () => {
    renderChat({ initialMessages: [], agent: 'opencode', quota });
    openMenu();
    expect(rowNames()).toEqual(['Options', 'Terminal']);
  });

  it('shows Handoff when only the daemon handoff is available, and no divider with nothing above', () => {
    const view = renderChat({ initialMessages: [], onHandoffCompleted: vi.fn() });
    openMenu();
    expect(rowNames()).toEqual(['Handoff…', 'Options', 'Terminal']);
    view.unmount();
    renderChat({ initialMessages: [] });
    openMenu();
    expect(screen.queryByRole('separator')).not.toBeInTheDocument();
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

  it('has no New chat button in the composer: + attaches an image and /new starts a chat', () => {
    const onNewChat = vi.fn();
    renderChat({ onOpenDrawer: vi.fn(), onNewChat });
    expect(screen.queryByRole('button', { name: /^new chat$/i })).not.toBeInTheDocument();
    const attach = screen.getByRole('button', { name: 'Attach image' });
    const send = screen.getByRole('button', { name: 'Send' });
    expect(send.closest('.rounded-card')).toContainElement(attach);
    fireEvent.click(attach);
    expect(onNewChat).not.toHaveBeenCalled();

    runSlash('new');
    expect(onNewChat).toHaveBeenCalledTimes(1);
  });

  it('opens the chats drawer from /chats', () => {
    const onOpenDrawer = vi.fn();
    renderChat({ onOpenDrawer });
    runSlash('chats');
    expect(onOpenDrawer).toHaveBeenCalledTimes(1);
  });

  it('opens Options from the menu', async () => {
    renderChat();
    openMenu();
    const menu = screen.getByRole('dialog', { name: 'Chat options' });
    fireEvent.click(within(menu).getByRole('button', { name: 'Options' }));
    expect(screen.queryByRole('dialog', { name: 'Chat options' })).not.toBeInTheDocument();
    expect(await screen.findByRole('dialog', { name: 'Options' })).toBeInTheDocument();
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
    // Below the composer: project, agent, model, effort and the Options button.
    expect(screen.getByRole('button', { name: 'Options' })).toBeEnabled();
    for (const name of ['Commands', 'Verification on']) {
      expect(screen.queryByRole('button', { name: new RegExp(`^${name}$`) })).not.toBeInTheDocument();
    }
    // Controls live inside the composer box, no separate bar above it.
    const send = screen.getByRole('button', { name: 'Send' });
    const box = send.closest('.rounded-card');
    expect(box).not.toBeNull();
    expect(within(box as HTMLElement).getByRole('button', { name: /^Model:/ })).toBeInTheDocument();
  });

  it('locks Model and hides /model and /options while a turn is running', async () => {
    let handlers: { onEvent: (e: unknown) => void; onStatus?: (s: string) => void } | null = null;
    const c = {
      ...client,
      connectStream: vi.fn((_s: string, _n: number, h: typeof handlers) => {
        handlers = h;
        return { close: vi.fn() };
      }),
    } as unknown as TillrClient;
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
    expect(screen.getByRole('button', { name: 'Stop' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Options' })).toBeDisabled();
    openMenu();
    const menu = screen.getByRole('dialog', { name: 'Chat options' });
    expect(within(menu).getByRole('button', { name: 'Options' })).toBeDisabled();
    fireEvent.keyDown(window, { key: 'Escape' });
    // /model and /options are not offered while a turn runs; /cancel is.
    fireEvent.change(screen.getByPlaceholderText(/queue message/i), { target: { value: '/' } });
    const list = screen.getByRole('listbox', { name: 'Slash commands' });
    expect(within(list).queryByText('/model')).not.toBeInTheDocument();
    expect(within(list).queryByText('/options')).not.toBeInTheDocument();
    expect(within(list).getByText('/cancel')).toBeInTheDocument();
  });
});

describe('/extensions', () => {
  it('opens Settings > Extensions from ChatScreen', () => {
    const onOpenSettings = vi.fn();
    renderChat({ onOpenSettings });
    runSlash('extensions');
    expect(onOpenSettings).toHaveBeenCalledWith('extensions');
  });
});
