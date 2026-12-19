import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import type { AgentType, EffortLevel } from '@shellgui/shared';
import type { ShellGuiClient } from '../src/api/client';
import { ChatSettingsBar } from '../src/components/ChatSettingsBar';

function setup(
  agent: AgentType,
  disabled = false,
  onSelectCommand?: (command: string, mode: 'send' | 'insert') => void,
  initial: { initialModel?: string; initialEffort?: EffortLevel } = {},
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
    plugins: [],
  });
  const updateSession = vi.fn();
  const onError = vi.fn();
  render(
    <ChatSettingsBar
      client={{ listModels, getExtensions, updateSession } as unknown as ShellGuiClient}
      sessionId="s1"
      agent={agent}
      initialChrome={false}
      disabled={disabled}
      onError={onError}
      onSelectCommand={onSelectCommand}
      {...initial}
    />,
  );
  return { listModels, getExtensions, updateSession, onError };
}

describe('ChatSettingsBar', () => {
  it('switches model from the list offered by the account', async () => {
    const { listModels, updateSession } = setup('claude');
    updateSession.mockResolvedValue({ model: 'haiku', chrome: false });

    fireEvent.click(screen.getByRole('button', { name: /default model/i }));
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
    fireEvent.click(await screen.findByRole('button', { name: /default model \(auto\)/i }));

    expect(updateSession).toHaveBeenCalledWith('s1', { model: null });
    // The daemon omits cleared settings from the response.
    expect(await screen.findByRole('button', { name: 'Model: Default model' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Effort: Auto' })).toBeInTheDocument();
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
    updateSession.mockResolvedValueOnce({ model: 'helium', chrome: false, effort: 'xhigh' });
    fireEvent.click(screen.getByRole('button', { name: 'Effort: High' }));
    const xhigh = await screen.findByRole('button', { name: 'Effort: XHigh' });
    expect(updateSession).toHaveBeenLastCalledWith('s1', { effort: 'xhigh' });

    await vi.waitFor(() => expect(xhigh).toBeEnabled());
    updateSession.mockResolvedValueOnce({ model: 'helium', chrome: false });
    fireEvent.click(xhigh);
    await vi.waitFor(() => expect(updateSession).toHaveBeenLastCalledWith('s1', { effort: null }));
  });

  it('toggles Chrome for claude and keeps it off when the update fails', async () => {
    const { updateSession, onError } = setup('claude');
    const toggle = screen.getByRole('switch', { name: 'Chrome' });

    updateSession.mockRejectedValueOnce(new Error('busy'));
    fireEvent.click(toggle);
    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith('busy'));
    expect(toggle).toHaveAttribute('aria-checked', 'false');

    await vi.waitFor(() => expect(toggle).toBeEnabled());
    updateSession.mockResolvedValueOnce({ chrome: true });
    fireEvent.click(toggle);
    expect(await screen.findByText(/chrome on/i)).toBeInTheDocument();
    expect(updateSession).toHaveBeenLastCalledWith('s1', { chrome: true });
  });

  it('hides Chrome for agy and locks settings while a turn runs', () => {
    setup('agy', true);
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /default model/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /effort: auto/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /skills: on/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /mcp: default/i })).toBeDisabled();
  });

  it('cycles effort, toggles skills, and configures MCP mid-chat', async () => {
    const { getExtensions, updateSession } = setup('agy');

    updateSession.mockResolvedValueOnce({ chrome: false, effort: 'low', disableSkills: false, safeMode: false });
    fireEvent.click(screen.getByRole('button', { name: /effort: auto/i }));
    expect(updateSession).toHaveBeenLastCalledWith('s1', { effort: 'low' });
    expect(await screen.findByRole('button', { name: /effort: low/i })).toBeInTheDocument();

    updateSession.mockResolvedValueOnce({ chrome: false, effort: 'low', disableSkills: true, safeMode: false });
    fireEvent.click(screen.getByRole('button', { name: /skills: on/i }));
    expect(updateSession).toHaveBeenLastCalledWith('s1', { disableSkills: true });
    expect(await screen.findByRole('button', { name: /skills: off/i })).toBeInTheDocument();

    updateSession.mockResolvedValueOnce({
      chrome: false,
      effort: 'low',
      disableSkills: true,
      safeMode: false,
      enabledMcps: [],
    });
    fireEvent.click(screen.getByRole('button', { name: /mcp: default/i }));
    expect(getExtensions).toHaveBeenCalledWith('agy');
    fireEvent.click(await screen.findByRole('button', { name: /^off$/i }));
    fireEvent.click(screen.getByRole('button', { name: /^apply$/i }));
    expect(updateSession).toHaveBeenLastCalledWith('s1', { enabledMcps: [] });
    expect(await screen.findByRole('button', { name: /mcp: off/i })).toBeInTheDocument();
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
    fireEvent.click(screen.getByRole('button', { name: /default model/i }));
    expect(await screen.findByRole('dialog', { name: 'Choose model' })).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('bottom-sheet-backdrop'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // Dismiss MCP via Escape
    fireEvent.click(screen.getByRole('button', { name: /mcp: default/i }));
    expect(await screen.findByRole('dialog', { name: 'Session MCP' })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // Dismiss Commands via Escape
    fireEvent.click(screen.getByRole('button', { name: 'Commands' }));
    expect(screen.getByRole('dialog', { name: 'Quick commands' })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // Mutual exclusivity: opening another sheet replaces the active one
    fireEvent.click(screen.getByRole('button', { name: /default model/i }));
    expect(await screen.findByRole('dialog', { name: 'Choose model' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /mcp: default/i }));
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(screen.getByRole('dialog', { name: 'Session MCP' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Commands' }));
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(screen.getByRole('dialog', { name: 'Quick commands' })).toBeInTheDocument();
  });
});
