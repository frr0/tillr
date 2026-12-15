import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import type { AgentType } from '@shellgui/shared';
import type { ShellGuiClient } from '../src/api/client';
import { ChatSettingsBar } from '../src/components/ChatSettingsBar';

function setup(agent: AgentType, disabled = false) {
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
});
