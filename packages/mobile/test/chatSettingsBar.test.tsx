import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import type { AgentType, EffortLevel } from '@shellgui/shared';
import type { ShellGuiClient } from '../src/api/client';
import { ChatSettingsBar } from '../src/components/ChatSettingsBar';

function setup(
  agent: AgentType,
  disabled = false,
  onSelectCommand?: (command: string, mode: 'send' | 'insert') => void,
  initial: { initialModel?: string; initialEffort?: EffortLevel; initialSafeMode?: boolean } = {},
) {
  const listModels = vi.fn().mockResolvedValue({
    agent,
    plan: 'Claude Pro',
    models: [{ value: 'haiku', label: 'Haiku 5.5', group: 'Current models' }],
  });
  const getExtensions = vi.fn().mockResolvedValue({
    agent,
    mcps: [
      { id: 'github', name: 'github', enabled: true },
      { id: 'memory', name: 'memory', enabled: false },
    ],
    plugins: [{ id: 'p1', name: 'Sample plugin', enabled: true }],
  });
  const toggleExtension = vi.fn().mockResolvedValue({
    agent,
    mcps: [
      { id: 'github', name: 'github', enabled: true },
      { id: 'memory', name: 'memory', enabled: true },
    ],
    plugins: [{ id: 'p1', name: 'Sample plugin', enabled: true }],
  });
  const updateSession = vi.fn();
  const onError = vi.fn();
  const result = render(
    <ChatSettingsBar
      client={{ listModels, getExtensions, toggleExtension, updateSession } as unknown as ShellGuiClient}
      sessionId="s1"
      agent={agent}
      initialChrome={false}
      disabled={disabled}
      onError={onError}
      onSelectCommand={onSelectCommand}
      {...initial}
    />,
  );
  return { listModels, getExtensions, toggleExtension, updateSession, onError, ...result };
}

describe('ChatSettingsBar', () => {
  it('renders only Model, Options, and Commands buttons inline', () => {
    setup('claude', false, vi.fn());

    expect(screen.getByRole('button', { name: 'Model: Auto model' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Options' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Commands' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Model: Auto model' }).parentElement!.className).toContain('flex-nowrap');

    // No separate inline Effort / Skills / MCP / Chrome chips
    expect(screen.queryByRole('button', { name: /effort:/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /skills:/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /mcp:/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('switch', { name: 'Chrome' })).not.toBeInTheDocument();
  });

  it('switches model from the list offered by the account', async () => {
    const { listModels, updateSession } = setup('claude');
    updateSession.mockResolvedValue({ model: 'haiku', chrome: false });

    fireEvent.click(screen.getByRole('button', { name: /auto model/i }));
    fireEvent.click(await screen.findByRole('button', { name: /haiku 5\.5/i }));

    expect(listModels).toHaveBeenCalledWith('claude');
    expect(updateSession).toHaveBeenCalledWith('s1', { model: 'haiku' });
    expect(await screen.findByRole('button', { name: 'Model: Haiku 5.5' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('goes back to the default model mid-chat', async () => {
    const { updateSession } = setup('agy', false, undefined, {
      initialModel: 'helium',
      initialEffort: 'xhigh',
    });
    updateSession.mockResolvedValue({ chrome: false });

    fireEvent.click(screen.getByRole('button', { name: 'Model: helium' }));
    fireEvent.click(await screen.findByRole('button', { name: /auto model/i }));

    expect(updateSession).toHaveBeenCalledWith('s1', { model: null });
    // The daemon omits cleared settings from the response.
    expect(await screen.findByRole('button', { name: 'Model: Auto model' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Options' }));
    const optionsDialog = await screen.findByRole('dialog', { name: 'Options' });
    expect(within(optionsDialog).getByRole('button', { name: 'Effort: Auto' })).toBeInTheDocument();
  });

  it('cycles only the efforts offered by the selected model', async () => {
    const { listModels, updateSession } = setup('agy', false, undefined, {
      initialModel: 'helium',
      initialEffort: 'high',
    });
    listModels.mockResolvedValue({
      agent: 'agy',
      models: [
        { value: 'helium', label: 'Helium', group: 'Gemini', efforts: ['low', 'medium', 'high', 'xhigh'] },
      ],
    });

    fireEvent.click(screen.getByRole('button', { name: 'Options, 1 override' }));
    const optionsDialog = await screen.findByRole('dialog', { name: 'Options' });

    updateSession.mockResolvedValueOnce({ model: 'helium', chrome: false, effort: 'xhigh' });
    fireEvent.click(within(optionsDialog).getByRole('button', { name: 'Effort: High' }));
    const xhigh = await within(optionsDialog).findByRole('button', { name: 'Effort: XHigh' });
    expect(updateSession).toHaveBeenLastCalledWith('s1', { effort: 'xhigh' });

    await vi.waitFor(() => expect(xhigh).toBeEnabled());
    updateSession.mockResolvedValueOnce({ model: 'helium', chrome: false });
    fireEvent.click(xhigh);
    await vi.waitFor(() => expect(updateSession).toHaveBeenLastCalledWith('s1', { effort: null }));
  });

  it('toggles Chrome inside Options for claude (and hides Permission mode) and keeps it off when update fails', async () => {
    const { updateSession, onError } = setup('claude');
    fireEvent.click(screen.getByRole('button', { name: 'Options' }));
    const optionsDialog = await screen.findByRole('dialog', { name: 'Options' });
    const toggle = within(optionsDialog).getByRole('switch', { name: 'Chrome' });
    expect(within(optionsDialog).queryByRole('group', { name: 'Permission mode' })).not.toBeInTheDocument();

    updateSession.mockRejectedValueOnce(new Error('busy'));
    fireEvent.click(toggle);
    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith('busy'));
    expect(within(optionsDialog).getByRole('alert')).toHaveTextContent('busy');
    expect(toggle).toHaveAttribute('aria-checked', 'false');

    await vi.waitFor(() => expect(toggle).toBeEnabled());
    updateSession.mockResolvedValueOnce({ chrome: true });
    fireEvent.click(toggle);
    expect(await within(optionsDialog).findByText(/chrome on/i)).toBeInTheDocument();
    expect(within(optionsDialog).queryByRole('alert')).not.toBeInTheDocument();
    expect(within(optionsDialog).getByText(/uses your logins/i)).toBeInTheDocument();
    expect(updateSession).toHaveBeenLastCalledWith('s1', { chrome: true });
    expect(screen.getByRole('button', { name: 'Options, 1 override' })).toBeInTheDocument();
  });

  it('hides Chrome for agy and locks Model and Options while a turn runs (and allows closing an open sheet)', async () => {
    const { rerender, listModels, getExtensions, toggleExtension, updateSession, onError } = setup('agy', false);

    fireEvent.click(screen.getByRole('button', { name: 'Options' }));
    const dialog = await screen.findByRole('dialog', { name: 'Options' });
    expect(within(dialog).queryByRole('switch', { name: 'Chrome' })).not.toBeInTheDocument();

    // Turn starts running while Options sheet is open -> controls lock, Close still works
    rerender(
      <ChatSettingsBar
        client={{ listModels, getExtensions, toggleExtension, updateSession } as unknown as ShellGuiClient}
        sessionId="s1"
        agent="agy"
        initialChrome={false}
        disabled={true}
        onError={onError}
      />,
    );

    expect(screen.getByRole('button', { name: /auto model/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Options' })).toBeDisabled();
    expect(within(dialog).getByRole('button', { name: 'Full' })).toBeDisabled();
    expect(within(dialog).getByRole('button', { name: 'Lite' })).toBeDisabled();
    expect(within(dialog).getByRole('switch', { name: 'Skills' })).toBeDisabled();
    expect(within(dialog).getByRole('switch', { name: 'Safe mode' })).toBeDisabled();
    expect(within(dialog).getByRole('button', { name: 'Off' })).toBeDisabled();

    const closeBtn = within(dialog).getByRole('button', { name: 'Close' });
    expect(closeBtn).toBeEnabled();
    fireEvent.click(closeBtn);
    expect(screen.queryByRole('dialog', { name: 'Options' })).not.toBeInTheDocument();
  });

  it('applies Preset, Effort, Skills, Safe mode, and MCP chips immediately without an Apply button', async () => {
    const { getExtensions, updateSession } = setup('agy');

    fireEvent.click(screen.getByRole('button', { name: 'Options' }));
    const optionsDialog = await screen.findByRole('dialog', { name: 'Options' });
    expect(getExtensions).toHaveBeenCalledWith('agy');
    expect(within(optionsDialog).queryByRole('button', { name: /^apply$/i })).not.toBeInTheDocument();
    expect(within(optionsDialog).queryByRole('button', { name: /^mcp:/i })).not.toBeInTheDocument();
    expect(within(optionsDialog).queryByRole('switch', { name: 'Chrome' })).not.toBeInTheDocument();

    // Lite preset applies effort/skills/safeMode/enabledMcps in one call
    updateSession.mockResolvedValueOnce({
      chrome: false,
      effort: 'low',
      disableSkills: true,
      safeMode: false,
      enabledMcps: [],
    });
    fireEvent.click(within(optionsDialog).getByRole('button', { name: 'Lite' }));
    expect(updateSession).toHaveBeenLastCalledWith('s1', {
      effort: 'low',
      disableSkills: true,
      safeMode: false,
      enabledMcps: [],
    });
    await vi.waitFor(() =>
      expect(within(optionsDialog).getByRole('button', { name: 'Lite' })).toHaveAttribute('aria-pressed', 'true'),
    );

    // Safe mode switch updates immediately and derives Custom preset
    updateSession.mockResolvedValueOnce({
      chrome: false,
      effort: 'low',
      disableSkills: true,
      safeMode: true,
      enabledMcps: [],
    });
    fireEvent.click(within(optionsDialog).getByRole('switch', { name: 'Safe mode' }));
    expect(updateSession).toHaveBeenLastCalledWith('s1', { safeMode: true });
    expect(await within(optionsDialog).findByText('Custom')).toBeInTheDocument();

    // Clicking an MCP chip applies immediately without needing an Apply button
    const memoryChip = await within(optionsDialog).findByRole('button', { name: 'memory' });
    updateSession.mockResolvedValueOnce({
      chrome: false,
      effort: 'low',
      disableSkills: true,
      safeMode: true,
      enabledMcps: ['memory'],
    });
    fireEvent.click(memoryChip);
    expect(updateSession).toHaveBeenLastCalledWith('s1', { enabledMcps: ['memory'] });
    expect(await within(optionsDialog).findByText('1 selected')).toBeInTheDocument();

    // Trigger badge counts effort + skills + safeMode + enabledMcps = 4 overrides
    expect(screen.getByRole('button', { name: 'Options, 4 overrides' })).toHaveTextContent('4');

    // Clicking Default clears session MCP override immediately
    updateSession.mockResolvedValueOnce({
      chrome: false,
      effort: 'low',
      disableSkills: true,
      safeMode: true,
      enabledMcps: undefined,
    });
    fireEvent.click(within(optionsDialog).getByRole('button', { name: 'Default' }));
    expect(updateSession).toHaveBeenLastCalledWith('s1', { enabledMcps: null });
    await vi.waitFor(() =>
      expect(within(optionsDialog).getByRole('button', { name: 'Default' })).toHaveAttribute('aria-pressed', 'true'),
    );

    // Full preset resets everything cleanly
    updateSession.mockResolvedValueOnce({
      chrome: false,
      effort: undefined,
      disableSkills: false,
      safeMode: false,
      enabledMcps: undefined,
    });
    fireEvent.click(within(optionsDialog).getByRole('button', { name: 'Full' }));
    expect(updateSession).toHaveBeenLastCalledWith('s1', {
      effort: null,
      disableSkills: false,
      safeMode: false,
      enabledMcps: null,
    });
    await vi.waitFor(() =>
      expect(within(optionsDialog).getByRole('button', { name: 'Full' })).toHaveAttribute('aria-pressed', 'true'),
    );
    expect(within(optionsDialog).queryByText('Custom')).not.toBeInTheDocument();
  });

  it('keeps Global defaults collapsed by default, toggles global extensions without altering session enabledMcps, and collapses on reopen', async () => {
    const { toggleExtension, updateSession } = setup('agy');

    fireEvent.click(screen.getByRole('button', { name: 'Options' }));
    const dialog = await screen.findByRole('dialog', { name: 'Options' });

    // Set session override to Off first
    updateSession.mockResolvedValueOnce({
      chrome: false,
      disableSkills: false,
      safeMode: false,
      enabledMcps: [],
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Off' }));
    await vi.waitFor(() =>
      expect(within(dialog).getByRole('button', { name: 'Off' })).toHaveAttribute('aria-pressed', 'true'),
    );

    // Global defaults starts collapsed
    const disclosure = within(dialog).getByRole('button', { name: /global defaults/i });
    expect(disclosure).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(disclosure);
    expect(disclosure).toHaveAttribute('aria-expanded', 'true');
    expect(await within(dialog).findByText('Sample plugin')).toBeInTheDocument();

    // Toggling global MCP calls toggleExtension, NOT updateSession
    updateSession.mockClear();
    fireEvent.click(within(dialog).getByRole('switch', { name: 'Global MCP memory' }));
    await vi.waitFor(() =>
      expect(toggleExtension).toHaveBeenCalledWith({
        agent: 'agy',
        kind: 'mcp',
        id: 'memory',
        enabled: true,
      }),
    );
    expect(updateSession).not.toHaveBeenCalled();
    expect(within(dialog).getByRole('button', { name: 'Off' })).toHaveAttribute('aria-pressed', 'true');

    // Close and reopen -> Global defaults is collapsed again
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    fireEvent.click(screen.getByRole('button', { name: 'Options, 1 override' }));
    const reopened = await screen.findByRole('dialog', { name: 'Options' });
    expect(within(reopened).getByRole('button', { name: /global defaults/i })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
  });

  it('opens quick commands sheet with claude-specific entries and dispatches send/insert', () => {
    const onSelectCommand = vi.fn();
    setup('claude', false, onSelectCommand);

    fireEvent.click(screen.getByRole('button', { name: 'Commands' }));
    expect(screen.getByRole('dialog', { name: 'Quick commands' })).toBeInTheDocument();
    expect(screen.getByText('/cost')).toBeInTheDocument();
    expect(screen.getByText('/team-lead')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /\/usage/i }));
    expect(onSelectCommand).toHaveBeenCalledWith('/usage', 'send');
    expect(screen.queryByRole('dialog', { name: 'Quick commands' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Commands' }));
    fireEvent.click(screen.getByRole('button', { name: /\/btw/i }));
    expect(onSelectCommand).toHaveBeenCalledWith('/btw ', 'insert');
    expect(screen.queryByRole('dialog', { name: 'Quick commands' })).not.toBeInTheDocument();
  });

  it('shows agy-specific quick commands and keeps Commands enabled while running', () => {
    const onSelectCommand = vi.fn();
    setup('agy', true, onSelectCommand);

    const commandsBtn = screen.getByRole('button', { name: 'Commands' });
    expect(commandsBtn).toBeEnabled();

    fireEvent.click(commandsBtn);
    expect(screen.getByRole('dialog', { name: 'Quick commands' })).toBeInTheDocument();
    expect(screen.getByText('/boost')).toBeInTheDocument();
    expect(screen.getByText('/teamwork')).toBeInTheDocument();
    expect(screen.queryByText('/cost')).not.toBeInTheDocument();
  });

  it('dismisses sheets on backdrop click and Escape, and keeps them mutually exclusive', async () => {
    const onSelectCommand = vi.fn();
    setup('claude', false, onSelectCommand);

    // Dismiss Models via backdrop
    fireEvent.click(screen.getByRole('button', { name: /auto model/i }));
    expect(await screen.findByRole('dialog', { name: 'Choose model' })).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('bottom-sheet-backdrop'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // Dismiss Options via Escape
    fireEvent.click(screen.getByRole('button', { name: 'Options' }));
    expect(await screen.findByRole('dialog', { name: 'Options' })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // Dismiss Commands via Escape
    fireEvent.click(screen.getByRole('button', { name: 'Commands' }));
    expect(screen.getByRole('dialog', { name: 'Quick commands' })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // Mutual exclusivity: opening another sheet replaces the active one
    fireEvent.click(screen.getByRole('button', { name: /auto model/i }));
    expect(await screen.findByRole('dialog', { name: 'Choose model' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Options' }));
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(screen.getByRole('dialog', { name: 'Options' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Commands' }));
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(screen.getByRole('dialog', { name: 'Quick commands' })).toBeInTheDocument();
  });
});
