import { describe, it, expect, vi } from 'vitest';
import { act, render, screen, fireEvent, within } from '@testing-library/react';
import type { AgentType, EffortLevel, ModelOption } from '@tillr/shared';
import type { TillrClient } from '../src/api/client';
import { ChatSettingsBar } from '../src/components/ChatSettingsBar';

function setup(
  agent: AgentType,
  disabled = false,
  initial: { initialModel?: string; initialEffort?: EffortLevel; initialSafeMode?: boolean } = {},
  models: ModelOption[] = [{ value: 'haiku', label: 'Haiku 5.5', group: 'Current models' }],
) {
  const listModels = vi.fn().mockResolvedValue({
    agent,
    plan: 'Claude Pro',
    models,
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
  let seq = 0;
  const ui = (sheet?: 'models' | 'options', isDisabled = disabled) => (
    <ChatSettingsBar
      client={{ listModels, getExtensions, toggleExtension, updateSession } as unknown as TillrClient}
      sessionId="s1"
      agent={agent}
      initialChrome={false}
      disabled={isDisabled}
      onError={onError}
      openRequest={sheet ? { sheet, seq: ++seq } : null}
      {...initial}
    />
  );
  const result = render(ui());
  // Same path as the /options slash command, which sets openRequest.
  const openOptions = () => act(() => result.rerender(ui('options')));
  return { listModels, getExtensions, toggleExtension, updateSession, onError, openOptions, ...result };
}

describe('ChatSettingsBar', () => {
  it('renders the Model, Effort and Options chips inline (no Commands or attach buttons)', () => {
    setup('claude');

    expect(screen.getByRole('button', { name: 'Model: Default' })).toBeInTheDocument();
    const effortChip = screen.getByRole('button', { name: 'Effort: Auto' });
    expect(effortChip.nextElementSibling).toBe(screen.getByRole('button', { name: 'Options' }));
    expect(screen.queryByRole('button', { name: 'Commands' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Attach image' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Model: Default' }).parentElement!.className).toContain('flex-nowrap');

    // Effort has its own chip; no inline Skills / MCP / Chrome chips
    expect(screen.getByRole('button', { name: 'Effort: Auto' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /skills:/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /mcp:/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('switch', { name: 'Chrome' })).not.toBeInTheDocument();
  });

  it('opens the Options sheet from the inline button', async () => {
    setup('claude');
    fireEvent.click(screen.getByRole('button', { name: 'Options' }));
    expect(await screen.findByRole('dialog', { name: 'Options' })).toBeInTheDocument();
  });

  it('disables the Options button while a turn runs', () => {
    setup('claude', true);
    expect(screen.getByRole('button', { name: 'Options' })).toBeDisabled();
  });

  it('shows the Options button when the model offers no efforts', async () => {
    setup('agy', false, { initialModel: 'flat' }, [{ value: 'flat', label: 'Flat', group: 'Gemini', efforts: [] }]);
    fireEvent.click(screen.getByRole('button', { name: 'Model: flat' }));
    await screen.findByRole('dialog', { name: 'Choose model' });
    expect(screen.queryByRole('button', { name: /^effort:/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Options' })).toBeInTheDocument();
  });

  it('switches model from the list offered by the account', async () => {
    const { listModels, updateSession } = setup('claude');
    updateSession.mockResolvedValue({ model: 'haiku', chrome: false });

    fireEvent.click(screen.getByRole('button', { name: 'Model: Default' }));
    fireEvent.click(await screen.findByRole('button', { name: /haiku 5\.5/i }));

    expect(listModels).toHaveBeenCalledWith('claude');
    expect(updateSession).toHaveBeenCalledWith('s1', { model: 'haiku' });
    expect(await screen.findByRole('button', { name: 'Model: Haiku 5.5' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('goes back to the default model mid-chat', async () => {
    const { updateSession, openOptions } = setup('agy', false, {
      initialModel: 'helium',
      initialEffort: 'xhigh',
    });
    updateSession.mockResolvedValue({ chrome: false });

    fireEvent.click(screen.getByRole('button', { name: 'Model: helium' }));
    fireEvent.click(await screen.findByRole('button', { name: /^default/i }));

    expect(updateSession).toHaveBeenCalledWith('s1', { model: null });
    // The daemon omits cleared settings from the response.
    expect(await screen.findByRole('button', { name: 'Model: Default' })).toBeInTheDocument();

    openOptions();
    const optionsDialog = await screen.findByRole('dialog', { name: 'Options' });
    expect(within(optionsDialog).getByRole('combobox', { name: 'Effort' })).toHaveValue('');
  });

  it('offers only the efforts of the selected model', async () => {
    const { updateSession, openOptions } = setup(
      'agy',
      false,
      { initialModel: 'helium', initialEffort: 'high' },
      [{ value: 'helium', label: 'Helium', group: 'Gemini', efforts: ['low', 'medium', 'high', 'xhigh'] }],
    );
    // The model list loads on mount.
    await act(async () => {});

    openOptions();
    const optionsDialog = await screen.findByRole('dialog', { name: 'Options' });

    updateSession.mockResolvedValueOnce({ model: 'helium', chrome: false, effort: 'xhigh' });
    const effort = within(optionsDialog).getByRole('combobox', { name: 'Effort' });
    fireEvent.change(effort, { target: { value: 'xhigh' } });
    await vi.waitFor(() => expect(updateSession).toHaveBeenLastCalledWith('s1', { effort: 'xhigh' }));

    updateSession.mockResolvedValueOnce({ model: 'helium', chrome: false });
    fireEvent.change(effort, { target: { value: '' } });
    await vi.waitFor(() => expect(updateSession).toHaveBeenLastCalledWith('s1', { effort: null }));
  });

  it('toggles Chrome inside Options for claude (and hides Permission mode) and keeps it off when update fails', async () => {
    const { updateSession, onError, openOptions } = setup('claude');
    openOptions();
    const optionsDialog = await screen.findByRole('dialog', { name: 'Options' });
    const toggle = within(optionsDialog).getByRole('switch', { name: 'Chrome' });
    expect(within(optionsDialog).queryByRole('combobox', { name: 'Permission mode' })).not.toBeInTheDocument();

    updateSession.mockRejectedValueOnce(new Error('busy'));
    fireEvent.click(toggle);
    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith('busy'));
    expect(within(optionsDialog).getByRole('alert')).toHaveTextContent('busy');
    expect(toggle).toHaveAttribute('aria-checked', 'false');

    await vi.waitFor(() => expect(toggle).toBeEnabled());
    updateSession.mockResolvedValueOnce({ chrome: true });
    fireEvent.click(toggle);
    await vi.waitFor(() => expect(toggle).toHaveAttribute('aria-checked', 'true'));
    expect(within(optionsDialog).queryByRole('alert')).not.toBeInTheDocument();
    expect(within(optionsDialog).getByText(/uses your logins/i)).toBeInTheDocument();
    expect(updateSession).toHaveBeenLastCalledWith('s1', { chrome: true });
  });

  it('hides Chrome for agy and locks Model and Options while a turn runs (and allows closing an open sheet)', async () => {
    const { rerender, listModels, getExtensions, toggleExtension, updateSession, onError, openOptions } = setup('agy', false);

    openOptions();
    const dialog = await screen.findByRole('dialog', { name: 'Options' });
    expect(within(dialog).queryByRole('switch', { name: 'Chrome' })).not.toBeInTheDocument();

    // Turn starts running while Options sheet is open -> controls lock, Close still works
    rerender(
      <ChatSettingsBar
        client={{ listModels, getExtensions, toggleExtension, updateSession } as unknown as TillrClient}
        sessionId="s1"
        agent="agy"
        initialChrome={false}
        disabled={true}
        onError={onError}
      />,
    );

    expect(screen.getByRole('button', { name: 'Model: Default' })).toBeDisabled();
    expect(within(dialog).getByRole('button', { name: 'Full' })).toBeDisabled();
    expect(within(dialog).getByRole('button', { name: 'Lite' })).toBeDisabled();
    expect(within(dialog).getByRole('switch', { name: 'Skills' })).toBeDisabled();
    expect(within(dialog).getByRole('switch', { name: 'Safe mode' })).toBeDisabled();
    expect(within(dialog).getByRole('switch', { name: 'MCP servers' })).toBeDisabled();

    const closeBtn = within(dialog).getByRole('button', { name: 'Close' });
    expect(closeBtn).toBeEnabled();
    fireEvent.click(closeBtn);
    expect(screen.queryByRole('dialog', { name: 'Options' })).not.toBeInTheDocument();
  });

  it('applies Preset, Effort, Skills, Safe mode, and MCP chips immediately without an Apply button', async () => {
    const { getExtensions, updateSession, openOptions } = setup('agy');

    openOptions();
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
    const memoryChip = await within(optionsDialog).findByRole('switch', { name: 'MCP memory' });
    updateSession.mockResolvedValueOnce({
      chrome: false,
      effort: 'low',
      disableSkills: true,
      safeMode: true,
      enabledMcps: ['memory'],
    });
    fireEvent.click(memoryChip);
    expect(updateSession).toHaveBeenLastCalledWith('s1', { enabledMcps: ['memory'] });
    expect(await within(optionsDialog).findByText(/(1 of \d+|1 selected) · custom/)).toBeInTheDocument();

    // Switching MCP servers off then on clears the session MCP override immediately
    updateSession.mockResolvedValueOnce({
      chrome: false,
      effort: 'low',
      disableSkills: true,
      safeMode: true,
      enabledMcps: [],
    });
    const mcpSwitch = () => within(optionsDialog).getByRole('switch', { name: 'MCP servers' });
    expect(mcpSwitch()).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(mcpSwitch());
    expect(updateSession).toHaveBeenLastCalledWith('s1', { enabledMcps: [] });
    await vi.waitFor(() => expect(mcpSwitch()).toHaveAttribute('aria-checked', 'false'));
    updateSession.mockResolvedValueOnce({
      chrome: false,
      effort: 'low',
      disableSkills: true,
      safeMode: true,
      enabledMcps: undefined,
    });
    fireEvent.click(mcpSwitch());
    expect(updateSession).toHaveBeenLastCalledWith('s1', { enabledMcps: null });
    await vi.waitFor(() => expect(mcpSwitch()).toHaveAttribute('aria-checked', 'true'));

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
    const { toggleExtension, updateSession, openOptions } = setup('agy');

    openOptions();
    const dialog = await screen.findByRole('dialog', { name: 'Options' });

    // Set session override to Off first
    updateSession.mockResolvedValueOnce({
      chrome: false,
      disableSkills: false,
      safeMode: false,
      enabledMcps: [],
    });
    fireEvent.click(within(dialog).getByRole('switch', { name: 'MCP servers' }));
    await vi.waitFor(() =>
      expect(within(dialog).getByRole('switch', { name: 'MCP servers' })).toHaveAttribute('aria-checked', 'false'),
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
    expect(within(dialog).getByRole('switch', { name: 'MCP servers' })).toHaveAttribute('aria-checked', 'false');

    // Close and reopen -> Global defaults is collapsed again
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    openOptions();
    const reopened = await screen.findByRole('dialog', { name: 'Options' });
    expect(within(reopened).getByRole('button', { name: /global defaults/i })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
  });

  it('dismisses sheets on backdrop click and Escape, and keeps them mutually exclusive', async () => {
    const { openOptions } = setup('claude');

    // Dismiss Models via backdrop
    fireEvent.click(screen.getByRole('button', { name: 'Model: Default' }));
    expect(await screen.findByRole('dialog', { name: 'Choose model' })).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('bottom-sheet-backdrop'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // Dismiss Options via Escape
    openOptions();
    expect(await screen.findByRole('dialog', { name: 'Options' })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // Mutual exclusivity: opening another sheet replaces the active one
    fireEvent.click(screen.getByRole('button', { name: 'Model: Default' }));
    expect(await screen.findByRole('dialog', { name: 'Choose model' })).toBeInTheDocument();
    openOptions();
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(screen.getByRole('dialog', { name: 'Options' })).toBeInTheDocument();
  });
});
