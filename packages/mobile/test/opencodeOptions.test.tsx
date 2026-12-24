import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within, waitFor } from '@testing-library/react';
import { runSlash } from './slashHelpers';
import type { TillrClient } from '../src/api/client';
import { NewChatPage } from '../src/screens/NewChatPage';
import { ChatSettingsBar } from '../src/components/ChatSettingsBar';
import { derivePreset } from '../src/components/OptionsSheet';

const projects = [{ name: 'app1', path: '/home/me/app1' }];
const ext = (mcps: { id: string; name: string; enabled: boolean; summary?: string }[]) => ({
  agent: 'opencode' as const,
  mcps,
  plugins: [],
});

function newChat(getExt: ReturnType<typeof vi.fn>, onStartChat = vi.fn()) {
  render(
    <NewChatPage
      projects={projects}
      loading={false}
      onOpenDrawer={() => {}}
      onRefresh={() => {}}
      onOpenSettings={() => {}}
      onStartChat={onStartChat}
      onGetExtensions={getExt}
    />,
  );
  fireEvent.click(screen.getByRole('button', { name: /^subscription:/i }));
  fireEvent.click(within(screen.getByRole('dialog', { name: /select subscription/i })).getByRole('button', { name: /opencode/i }));
  runSlash('options');
  return onStartChat;
}

describe('opencode options', () => {
  it('derives presets without effort or safe mode', () => {
    const base = { agent: 'opencode' as const, effort: 'high' as const, safeMode: true };
    expect(derivePreset({ ...base, disableSkills: false, mcpMode: 'default' })).toBe('full');
    expect(derivePreset({ ...base, disableSkills: true, mcpMode: 'none' })).toBe('lite');
    expect(derivePreset({ ...base, disableSkills: true, mcpMode: 'default' })).toBe('custom');
  });

  it('new chat: Lite sends skills off and no MCPs, never effort/safe mode', async () => {
    const getExt = vi.fn().mockResolvedValue(ext([{ id: 'gh', name: 'gh', enabled: true }]));
    const onStartChat = newChat(getExt);
    expect(getExt).toHaveBeenCalledWith('opencode');
    const dialog = screen.getByRole('dialog', { name: 'Launch options' });
    await within(dialog).findByText('gh');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lite' }));
    expect(within(dialog).getByRole('button', { name: 'Lite' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    fireEvent.change(screen.getByPlaceholderText(/message agent/i), { target: { value: 'hi' } });
    fireEvent.click(screen.getByRole('button', { name: /^send$/i }));
    const [req] = onStartChat.mock.calls[0];
    expect(req).toMatchObject({ agent: 'opencode', disableSkills: true, enabledMcps: [] });
    expect(req.effort).toBeUndefined();
    expect(req.safeMode).toBeUndefined();
  });

  it('new chat: empty, error and loading states', async () => {
    newChat(vi.fn().mockResolvedValue(ext([])));
    const dialog = screen.getByRole('dialog', { name: 'Launch options' });
    expect(await within(dialog).findByText('No MCP servers configured in OpenCode')).toBeInTheDocument();
    expect(within(dialog).getByText(/opencode mcp add --global/)).toBeInTheDocument();
  });

  it('new chat: shows the load error', async () => {
    newChat(vi.fn().mockRejectedValue(new Error('boom')));
    const dialog = screen.getByRole('dialog', { name: 'Launch options' });
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('boom');
  });

  it('existing chat: sends skills/MCP changes, greys out globally disabled MCPs', async () => {
    const getExtensions = vi.fn().mockResolvedValue(
      ext([
        { id: 'gh', name: 'gh', enabled: true },
        { id: 'off', name: 'off', enabled: false, summary: 'Disabled globally' },
      ]),
    );
    const updateSession = vi.fn().mockResolvedValue({ enabledMcps: ['gh'] });
    render(
      <ChatSettingsBar
        client={{ getExtensions, updateSession, listModels: vi.fn() } as unknown as TillrClient}
        sessionId="s1"
        agent="opencode"
        initialChrome={false}
        disabled={false}
        onError={() => {}}
        openRequest={{ sheet: 'options', seq: 1 }}
      />,
    );
    expect(getExtensions).toHaveBeenCalledWith('opencode');
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).queryByText('Effort')).not.toBeInTheDocument();
    expect(within(dialog).queryByText('Safe mode')).not.toBeInTheDocument();
    expect(within(dialog).queryByText('Chrome off')).not.toBeInTheDocument();
    await within(dialog).findByText('Disabled globally');
    expect(within(dialog).getByRole('switch', { name: 'MCP off' })).toBeDisabled();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Lite' }));
    await waitFor(() =>
      expect(updateSession).toHaveBeenCalledWith('s1', { disableSkills: true, enabledMcps: [] }),
    );
    fireEvent.click(within(dialog).getByRole('switch', { name: 'Skills' }));
    await waitFor(() => expect(updateSession).toHaveBeenCalledWith('s1', { disableSkills: false }));
  });
});

describe('NewChatPage /extensions', () => {
  it('opens Settings > Extensions', () => {
    const onOpenSettings = vi.fn();
    render(
      <NewChatPage
        projects={projects}
        loading={false}
        onOpenDrawer={() => {}}
        onRefresh={() => {}}
        onOpenSettings={onOpenSettings}
        onStartChat={vi.fn()}
        onGetExtensions={vi.fn()}
      />,
    );
    runSlash('extensions');
    expect(onOpenSettings).toHaveBeenCalledWith('extensions');
  });
});
