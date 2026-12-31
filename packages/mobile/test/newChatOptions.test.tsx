import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { runSlash } from './slashHelpers';
import { NewChatPage } from '../src/screens/NewChatPage';

const projects = [
  { name: 'app1', path: '/home/user/projects/app1' },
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

    runSlash('options');
    const dialog = screen.getByRole('dialog', { name: 'Launch options' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');

    // Inside click keeps it open
    fireEvent.click(dialog);
    expect(screen.getByRole('dialog', { name: 'Launch options' })).toBeInTheDocument();

    // Backdrop click closes it
    fireEvent.click(screen.getByTestId('bottom-sheet-backdrop'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // Escape closes it
    runSlash('options');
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

    runSlash('options');
    const dialog = screen.getByRole('dialog', { name: 'Launch options' });

    // No separate Configure... sub-sheet, no duplicate MCP quick pill, no Chrome for non-Claude agents
    expect(within(dialog).queryByRole('button', { name: /configure/i })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: /^mcp:/i })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole('switch', { name: 'Chrome' })).not.toBeInTheDocument();
    // Permission mode is hidden for agy
    expect(within(dialog).queryByRole('group', { name: 'Permission mode' })).not.toBeInTheDocument();

    expect(onGetExtensions).toHaveBeenCalledWith('agy');
    expect(await within(dialog).findByRole('switch', { name: 'MCP GitHub' })).toBeInTheDocument();
    expect(within(dialog).getByRole('switch', { name: 'MCP Memory' })).toBeInTheDocument();

    // Global defaults starts collapsed
    const globalDisclosure = within(dialog).getByRole('button', { name: /global defaults/i });
    expect(globalDisclosure).toHaveAttribute('aria-expanded', 'false');
    expect(within(dialog).queryByText('Global Plugins')).not.toBeInTheDocument();
    expect(within(dialog).queryByText('Global MCP Servers')).not.toBeInTheDocument();

    // Clicking a session MCP chip switches preset to Custom
    expect(within(dialog).queryByText('Custom')).not.toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('switch', { name: 'MCP Memory' }));
    expect(within(dialog).getByText('Custom')).toBeInTheDocument();
    expect(within(dialog).getByText(/^\d of \d · custom$/)).toBeInTheDocument();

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
    expect(within(dialog).getByText(/^\d of \d · custom$/)).toBeInTheDocument();

    // Close and reopen -> Global defaults is collapsed by default again
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    runSlash('options');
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
    runSlash('options');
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
    runSlash('options');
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

    runSlash('options');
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

    runSlash('options');
    const dialog = screen.getByRole('dialog', { name: 'Launch options' });

    expect(within(dialog).getByRole('button', { name: 'Full' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(dialog).queryByText('Custom')).not.toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Lite' }));
    expect(within(dialog).getByRole('button', { name: 'Lite' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(dialog).getByRole('switch', { name: 'Skills' })).toHaveAttribute('aria-checked', 'false');
    expect(within(dialog).getByRole('switch', { name: 'MCP servers' })).toHaveAttribute('aria-checked', 'false');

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

  it('shows only the Model chip, filters slash commands by agent, always inserts agent commands into the draft, and ignores tillr commands while creating', () => {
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

    expect(screen.getByRole('button', { name: 'Model: Default' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /launch options/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Commands' })).not.toBeInTheDocument();

    // Default agent is agy -> shows agy commands, not claude-only /cost
    const input = screen.getByPlaceholderText(/message agent/i) as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '/' } });
    const agyList = screen.getByRole('listbox', { name: 'Slash commands' });
    expect(within(agyList).getByText('/boost')).toBeInTheDocument();
    expect(within(agyList).queryByText('/cost')).not.toBeInTheDocument();

    // Insert command populates composer draft without starting a chat
    fireEvent.click(within(agyList).getByRole('option', { name: /\/btw/i }));
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    expect(input.value).toBe('/btw ');
    expect(onStartChat).not.toHaveBeenCalled();

    // Switch to claude -> send-mode command (/compact) is only inserted into the draft, no session is spawned
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: /^subscription:/i }));
    fireEvent.click(within(screen.getByRole('dialog', { name: /select subscription/i })).getByRole('button', { name: /claude code/i }));
    fireEvent.change(input, { target: { value: '/' } });
    const claudeList = screen.getByRole('listbox', { name: 'Slash commands' });
    expect(within(claudeList).getByText('/cost')).toBeInTheDocument();
    expect(within(claudeList).queryByText('/boost')).not.toBeInTheDocument();

    fireEvent.click(within(claudeList).getByRole('option', { name: /\/compact/i }));
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    expect(input.value).toBe('/compact');
    expect(onStartChat).not.toHaveBeenCalled();

    // tillr slash commands do nothing while creating a session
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
    fireEvent.change(input, { target: { value: '/options' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.queryByRole('dialog', { name: 'Launch options' })).not.toBeInTheDocument();
  });

  it('tags tillr-managed MCP servers and offers no global toggle for them', async () => {
    const onGetExtensions = vi.fn().mockResolvedValue({
      agent: 'agy',
      mcps: [{ id: 'pw', name: 'pw', enabled: true, managed: true, summary: 'npx pw' }],
      plugins: [],
    });
    render(
      <NewChatPage
        projects={projects}
        loading={false}
        onOpenDrawer={() => {}}
        onRefresh={() => {}}
        onOpenSettings={() => {}}
        onStartChat={() => {}}
        onGetExtensions={onGetExtensions}
        onToggleExtension={vi.fn()}
      />,
    );
    runSlash('options');
    const dialog = screen.getByRole('dialog', { name: 'Launch options' });
    expect(await within(dialog).findByRole('switch', { name: 'MCP pw' })).toBeInTheDocument();
    expect(within(dialog).getByText('tillr')).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: /global defaults/i }));
    expect(within(dialog).queryByRole('switch', { name: 'Global MCP pw' })).not.toBeInTheDocument();
  });
});
