import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { NewChatPage } from '../src/screens/NewChatPage';

const projects = [
  { name: 'app1', path: '/home/francesco/Progetti/app1' },
];

describe('NewChatPage bottom sheets', () => {
  it('opens Launch options as a dialog and dismisses on backdrop click and Escape', () => {
    render(
      <NewChatPage
        projects={projects}
        loading={false}
        onOpenDrawer={() => {}}
        onRefresh={() => {}}
        onOpenSettings={() => {}}
        onStartChat={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /launch options/i }));
    const dialog = screen.getByRole('dialog', { name: 'Launch options' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');

    // Inside click keeps it open
    fireEvent.click(dialog);
    expect(screen.getByRole('dialog', { name: 'Launch options' })).toBeInTheDocument();

    // Backdrop click closes it
    fireEvent.click(screen.getByTestId('bottom-sheet-backdrop'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // Escape closes it
    fireEvent.click(screen.getByRole('button', { name: /launch options/i }));
    expect(screen.getByRole('dialog', { name: 'Launch options' })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('renders unified single-page Options with collapsed Global defaults, no Configure sub-sheet, and no duplicate MCP pill', async () => {
    const onGetExtensions = vi.fn().mockResolvedValue({
      agent: 'agy',
      mcps: [
        { id: 'github', name: 'GitHub', enabled: true },
        { id: 'memory', name: 'Memory', enabled: false },
      ],
      plugins: [{ id: 'p1', name: 'Playwright Plugin', enabled: true }],
    });
    const onToggleExtension = vi.fn().mockResolvedValue({
      agent: 'agy',
      mcps: [
        { id: 'github', name: 'GitHub', enabled: true },
        { id: 'memory', name: 'Memory', enabled: true },
      ],
      plugins: [{ id: 'p1', name: 'Playwright Plugin', enabled: true }],
    });
    const onStartChat = vi.fn();

    render(
      <NewChatPage
        projects={projects}
        loading={false}
        onOpenDrawer={() => {}}
        onRefresh={() => {}}
        onOpenSettings={() => {}}
        onStartChat={onStartChat}
        onGetExtensions={onGetExtensions}
        onToggleExtension={onToggleExtension}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /launch options/i }));
    const dialog = screen.getByRole('dialog', { name: 'Launch options' });

    // No separate Configure... sub-sheet, no duplicate MCP quick pill, no Chrome for non-Claude agents
    expect(within(dialog).queryByRole('button', { name: /configure/i })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: /^mcp:/i })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole('switch', { name: 'Chrome' })).not.toBeInTheDocument();
    // Permission mode is hidden for agy
    expect(within(dialog).queryByRole('group', { name: 'Permission mode' })).not.toBeInTheDocument();

    expect(onGetExtensions).toHaveBeenCalledWith('agy');
    expect(await within(dialog).findByRole('button', { name: 'GitHub' })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Memory' })).toBeInTheDocument();

    // Global defaults starts collapsed
    const globalDisclosure = within(dialog).getByRole('button', { name: /global defaults/i });
    expect(globalDisclosure).toHaveAttribute('aria-expanded', 'false');
    expect(within(dialog).queryByText('Global Plugins')).not.toBeInTheDocument();
    expect(within(dialog).queryByText('Global MCP Servers')).not.toBeInTheDocument();

    // Clicking a session MCP chip switches preset to Custom
    expect(within(dialog).queryByText('Custom')).not.toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Memory' }));
    expect(within(dialog).getByText('Custom')).toBeInTheDocument();
    expect(within(dialog).getByText('2 selected')).toBeInTheDocument();

    // Expand Global defaults inline
    fireEvent.click(globalDisclosure);
    expect(globalDisclosure).toHaveAttribute('aria-expanded', 'true');
    expect(within(dialog).getByText('Global Plugins')).toBeInTheDocument();
    expect(within(dialog).getByText('Playwright Plugin')).toBeInTheDocument();
    expect(within(dialog).getByText('Global MCP Servers')).toBeInTheDocument();

    // Toggling global MCP does not corrupt per-session selected MCP count
    fireEvent.click(within(dialog).getByRole('switch', { name: 'Global MCP Memory' }));
    await vi.waitFor(() =>
      expect(onToggleExtension).toHaveBeenCalledWith({
        agent: 'agy',
        kind: 'mcp',
        id: 'memory',
        enabled: true,
      }),
    );
    expect(within(dialog).getByText('2 selected')).toBeInTheDocument();

    // Close and reopen -> Global defaults is collapsed by default again
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /launch options/i }));
    const reopened = screen.getByRole('dialog', { name: 'Launch options' });
    expect(within(reopened).getByRole('button', { name: /global defaults/i })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    fireEvent.click(within(reopened).getByRole('button', { name: 'Close' }));

    // Send prompt verifies session enabledMcps override
    fireEvent.change(screen.getByPlaceholderText(/message agent/i), {
      target: { value: 'Hello' },
    });
    fireEvent.click(screen.getByRole('button', { name: /^send$/i }));
    expect(onStartChat).toHaveBeenCalledWith(
      expect.objectContaining({
        agent: 'agy',
        enabledMcps: ['github', 'memory'],
      }),
      'Hello',
      undefined,
    );
  });

  it('shows Permission mode for Claude new chat and sends selected mode', () => {
    const onStartChat = vi.fn();
    render(
      <NewChatPage
        projects={projects}
        loading={false}
        onOpenDrawer={() => {}}
        onRefresh={() => {}}
        onOpenSettings={() => {}}
        onStartChat={onStartChat}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /^subscription:/i }));
    fireEvent.click(within(screen.getByRole('dialog', { name: /select subscription/i })).getByRole('button', { name: /claude code/i }));
    fireEvent.click(screen.getByRole('button', { name: /launch options/i }));
    const dialog = screen.getByRole('dialog', { name: 'Launch options' });

    const permGroup = within(dialog).getByRole('group', { name: 'Permission mode' });
    fireEvent.click(within(permGroup).getByRole('button', { name: 'plan' }));
    expect(within(dialog).getByRole('switch', { name: 'Chrome' })).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    fireEvent.change(screen.getByPlaceholderText(/message agent/i), {
      target: { value: 'Plan it' },
    });
    fireEvent.click(screen.getByRole('button', { name: /^send$/i }));

    expect(onStartChat).toHaveBeenCalledWith(
      expect.objectContaining({
        agent: 'claude',
        permissionMode: 'plan',
      }),
      'Plan it',
      undefined,
    );
  });

  it('sends chrome only when switched on for Claude, then resets it and never changes the preset', () => {
    const onStartChat = vi.fn();
    render(
      <NewChatPage
        projects={projects}
        loading={false}
        onOpenDrawer={() => {}}
        onRefresh={() => {}}
        onOpenSettings={() => {}}
        onStartChat={onStartChat}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /^subscription:/i }));
    fireEvent.click(within(screen.getByRole('dialog', { name: /select subscription/i })).getByRole('button', { name: /claude code/i }));
    fireEvent.click(screen.getByRole('button', { name: /launch options/i }));
    let dialog = screen.getByRole('dialog', { name: 'Launch options' });
    const chromeSwitch = within(dialog).getByRole('switch', { name: 'Chrome' });
    expect(chromeSwitch).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(chromeSwitch);
    expect(within(dialog).getByText('Uses your logins')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Full' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));

    const send = (text: string) => {
      fireEvent.change(screen.getByPlaceholderText(/message agent/i), { target: { value: text } });
      fireEvent.click(screen.getByRole('button', { name: /^send$/i }));
    };
    send('one');
    expect(onStartChat.mock.calls[0][0]).toMatchObject({ agent: 'claude', chrome: true });

    send('two');
    expect(onStartChat.mock.calls[1][0]).not.toHaveProperty('chrome');

    fireEvent.click(screen.getByRole('button', { name: /launch options/i }));
    dialog = screen.getByRole('dialog', { name: 'Launch options' });
    expect(within(dialog).getByRole('switch', { name: 'Chrome' })).toHaveAttribute('aria-checked', 'false');
  });

  it('derives Preset between Full, Lite, and Custom when individual toggles change', () => {
    render(
      <NewChatPage
        projects={projects}
        loading={false}
        onOpenDrawer={() => {}}
        onRefresh={() => {}}
        onOpenSettings={() => {}}
        onStartChat={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /launch options/i }));
    const dialog = screen.getByRole('dialog', { name: 'Launch options' });

    expect(within(dialog).getByRole('button', { name: 'Full' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(dialog).queryByText('Custom')).not.toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Lite' }));
    expect(within(dialog).getByRole('button', { name: 'Lite' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(dialog).getByRole('switch', { name: 'Skills' })).toHaveAttribute('aria-checked', 'false');
    expect(within(dialog).getByRole('button', { name: 'Off' })).toHaveAttribute('aria-pressed', 'true');

    // Toggling Safe mode moves to Custom
    fireEvent.click(within(dialog).getByRole('switch', { name: 'Safe mode' }));
    expect(within(dialog).getByText('Custom')).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Full' })).toHaveAttribute('aria-pressed', 'false');
    expect(within(dialog).getByRole('button', { name: 'Lite' })).toHaveAttribute('aria-pressed', 'false');

    // Toggling Safe mode back off returns cleanly to Lite
    fireEvent.click(within(dialog).getByRole('switch', { name: 'Safe mode' }));
    expect(within(dialog).queryByText('Custom')).not.toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Lite' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('renders Model, Options, and Commands buttons, filters by agent, always inserts into draft, and disables Commands while creating', () => {
    const onStartChat = vi.fn();
    const onListModels = vi.fn().mockResolvedValue({
      agent: 'agy',
      models: [{ value: 'helium', label: 'Helium', group: 'Gemini' }],
    });

    const { rerender } = render(
      <NewChatPage
        projects={projects}
        loading={false}
        onOpenDrawer={() => {}}
        onRefresh={() => {}}
        onOpenSettings={() => {}}
        onStartChat={onStartChat}
        onListModels={onListModels}
      />,
    );

    expect(screen.getByRole('button', { name: /model: auto model/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /launch options/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Commands' })).toBeInTheDocument();

    // Default agent is agy -> shows agy commands, not claude-only /cost, and every badge says Insert
    fireEvent.click(screen.getByRole('button', { name: 'Commands' }));
    const agyDialog = screen.getByRole('dialog', { name: 'Quick commands' });
    expect(within(agyDialog).getByText('/boost')).toBeInTheDocument();
    expect(within(agyDialog).queryByText('/cost')).not.toBeInTheDocument();
    expect(within(agyDialog).queryByText('Send')).not.toBeInTheDocument();
    expect(within(agyDialog).getAllByText('Insert').length).toBeGreaterThan(0);

    // Insert command populates composer draft without starting a chat
    fireEvent.click(within(agyDialog).getByRole('button', { name: /\/btw/i }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    const input = screen.getByPlaceholderText(/message agent/i) as HTMLTextAreaElement;
    expect(input.value).toBe('/btw ');
    expect(onStartChat).not.toHaveBeenCalled();

    // Switch to claude -> send-mode command (/compact) still shows Insert badge and inserts into draft without spawning a session
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: /^subscription:/i }));
    fireEvent.click(within(screen.getByRole('dialog', { name: /select subscription/i })).getByRole('button', { name: /claude code/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Commands' }));
    const claudeDialog = screen.getByRole('dialog', { name: 'Quick commands' });
    expect(within(claudeDialog).getByText('/cost')).toBeInTheDocument();
    expect(within(claudeDialog).queryByText('/boost')).not.toBeInTheDocument();
    expect(within(claudeDialog).queryByText('Send')).not.toBeInTheDocument();

    fireEvent.click(within(claudeDialog).getByRole('button', { name: /\/compact/i }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(input.value).toBe('/compact');
    expect(onStartChat).not.toHaveBeenCalled();

    // Commands button is disabled while creating a session
    rerender(
      <NewChatPage
        projects={projects}
        loading={false}
        creating={true}
        onOpenDrawer={() => {}}
        onRefresh={() => {}}
        onOpenSettings={() => {}}
        onStartChat={onStartChat}
        onListModels={onListModels}
      />,
    );
    expect(screen.getByRole('button', { name: 'Commands' })).toBeDisabled();
  });
});
