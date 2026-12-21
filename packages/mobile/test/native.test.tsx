import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within, renderHook, act } from '@testing-library/react';
import { runSlash } from './slashHelpers';
import { useNativeBilling } from '../src/nativeBilling';
import type { ProviderKeysResponse } from '@shellgui/shared';
import type { ShellGuiClient } from '../src/api/client';
import { NewChatPage } from '../src/screens/NewChatPage';
import { NewChatSheet } from '../src/components/NewChatSheet';
import { ChatSettingsBar } from '../src/components/ChatSettingsBar';
import { AgentIcon } from '../src/components/AgentIcon';
import { SessionsScreen } from '../src/screens/SessionsScreen';
import { agentMeta } from '../src/agents';

const projects = [{ name: 'app1', path: '/home/francesco/Progetti/app1' }];

const keys = (configured: boolean): ProviderKeysResponse => ({
  keys: [
    {
      agent: 'native',
      envVar: 'SHELLGUI_NATIVE_API_KEY',
      configured,
      source: configured ? 'config' : 'none',
    },
  ],
});

async function selectNative() {
  fireEvent.click(screen.getByRole('button', { name: /^subscription:/i }));
  const dialog = screen.getByRole('dialog', { name: /select subscription/i });
  const nativeButton = within(dialog).getByRole('button', { name: /native/i });
  expect(nativeButton).toHaveTextContent('API key or local model');
  fireEvent.click(nativeButton);
}

describe('native agent UI', () => {
  it('has distinct metadata and icon and appears in session filters', () => {
    expect(agentMeta('native').label).toBe('Native');
    expect(agentMeta('native').text).not.toBe(agentMeta('claude').text);
    const nativeIcon = render(<AgentIcon agent="native" />).container.innerHTML;
    const claudeIcon = render(<AgentIcon agent="claude" />).container.innerHTML;
    expect(nativeIcon).not.toBe(claudeIcon);

    const conversations = [
      {
        id: 'c1',
        agent: 'native' as const,
        title: 'Local chat',
        cwd: projects[0].path,
        updatedAt: '2026-12-21T10:00:00Z',
        running: false,
      },
      {
        id: 'c2',
        agent: 'claude' as const,
        title: 'Claude chat',
        cwd: projects[0].path,
        updatedAt: '2026-12-21T09:00:00Z',
        running: false,
      },
    ];
    render(
      <SessionsScreen
        conversations={conversations}
        projects={projects}
        loading={false}
        onRefresh={() => {}}
        onOpenConversation={() => {}}
        onCreateSession={() => {}}
        onOpenSettings={() => {}}
      />,
    );
    expect(screen.getByRole('button', { name: 'native' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'native' }));
    expect(screen.getByText('Local chat')).toBeInTheDocument();
    expect(screen.queryByText('Claude chat')).not.toBeInTheDocument();
  });

  it('defaults billing to daemon config, reloads models with billingMode, and sends billingMode', async () => {
    const onStartChat = vi.fn();
    const onListModels = vi.fn(async (_agent, opts) =>
      opts?.billingMode === 'local'
        ? {
            agent: 'native' as const,
            models: [{ value: 'qwen3:14b', label: 'Qwen 3', group: 'Native' }],
          }
        : {
            agent: 'native' as const,
            models: [{ value: 'gpt-4o', label: 'GPT-4o', group: 'Native' }],
          },
    );
    render(
      <NewChatPage
        projects={projects}
        loading={false}
        onOpenDrawer={() => {}}
        onRefresh={() => {}}
        onOpenSettings={() => {}}
        onStartChat={onStartChat}
        onListModels={onListModels}
        onGetNativeConfig={async () => ({ billingMode: 'local', localModel: 'qwen3:14b' })}
        onGetProviderKeys={async () => keys(true)}
      />,
    );

    await selectNative();
    // Billing mode lives in the Launch options sheet, not below the composer.
    expect(screen.queryByRole('group', { name: 'Billing' })).not.toBeInTheDocument();
    runSlash('options');
    let billing = await screen.findByRole('group', { name: 'Billing' });
    expect(billing.className).toContain('whitespace-nowrap');
    await waitFor(() =>
      expect(within(billing).getByRole('button', { name: 'Local' })).toHaveAttribute(
        'aria-pressed',
        'true',
      ),
    );

    fireEvent.click(screen.getByRole('button', { name: /^model:/i }));
    await waitFor(() =>
      expect(onListModels).toHaveBeenCalledWith('native', { billingMode: 'local' }),
    );
    const defaultOption = await screen.findByRole('button', { name: /default model \(auto\)/i });
    expect(defaultOption).toHaveTextContent('Use the default model (qwen3:14b)');
    fireEvent.click(await screen.findByRole('button', { name: /qwen 3/i }));
    expect(screen.getByRole('button', { name: /^model: qwen 3/i })).toBeInTheDocument();

    runSlash('options');
    billing = await screen.findByRole('group', { name: 'Billing' });
    fireEvent.click(within(billing).getByRole('button', { name: 'API key' }));
    await waitFor(() =>
      expect(within(billing).getByRole('button', { name: 'API key' })).toHaveAttribute(
        'aria-pressed',
        'true',
      ),
    );
    expect(screen.getByRole('button', { name: /^model: auto model/i })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /^model:/i }));
    await waitFor(() =>
      expect(onListModels).toHaveBeenCalledWith('native', { billingMode: 'api-key' }),
    );
    fireEvent.click(await screen.findByRole('button', { name: /gpt-4o/i }));

    fireEvent.change(screen.getByPlaceholderText(/message agent/i), { target: { value: 'hello' } });
    fireEvent.click(screen.getByRole('button', { name: /^send$/i }));
    expect(onStartChat).toHaveBeenCalledWith(
      expect.objectContaining({ agent: 'native', billingMode: 'api-key', model: 'gpt-4o' }),
      'hello',
      undefined,
    );
  });

  it('warns and disables Start without a key, hides Effort/Chrome/permission presets/Commands, and keeps Safe mode', async () => {
    const onStartChat = vi.fn();
    render(
      <NewChatPage
        projects={projects}
        loading={false}
        onOpenDrawer={() => {}}
        onRefresh={() => {}}
        onOpenSettings={() => {}}
        onStartChat={onStartChat}
        onGetNativeConfig={async () => ({ billingMode: 'api-key' })}
        onGetProviderKeys={async () => keys(false)}
      />,
    );

    await selectNative();
    expect(
      await screen.findByText(/No API key — add it in Settings › Models/),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Commands' })).not.toBeInTheDocument();

    runSlash('options');
    const options = screen.getByRole('dialog', { name: 'Launch options' });
    expect(within(options).queryByText('Effort')).not.toBeInTheDocument();
    expect(within(options).queryByRole('switch', { name: 'Chrome' })).not.toBeInTheDocument();
    expect(within(options).queryByRole('group', { name: 'Permission mode' })).not.toBeInTheDocument();
    expect(within(options).getByRole('switch', { name: 'Safe mode' })).toBeInTheDocument();
    expect(within(options).getByRole('switch', { name: 'Skills' })).toBeInTheDocument();
    fireEvent.click(within(options).getByRole('button', { name: 'Close' }));

    fireEvent.change(screen.getByPlaceholderText(/message agent/i), { target: { value: 'hello' } });
    expect(screen.getByRole('button', { name: /^send$/i })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: /^send$/i }));
    expect(onStartChat).not.toHaveBeenCalled();
  });

  it('shows "Models unavailable" with the default-model option when native models fail', async () => {
    const onListModels = vi.fn().mockRejectedValue(new Error('HTTP 503'));
    render(
      <NewChatPage
        projects={projects}
        loading={false}
        onOpenDrawer={() => {}}
        onRefresh={() => {}}
        onOpenSettings={() => {}}
        onStartChat={() => {}}
        onListModels={onListModels}
        onGetNativeConfig={async () => ({ billingMode: 'api-key' })}
        onGetProviderKeys={async () => keys(true)}
      />,
    );
    await selectNative();
    fireEvent.click(screen.getByRole('button', { name: /^model:/i }));
    expect(await screen.findByText(/models unavailable/i)).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: /default model \(auto\)/i }),
    ).toBeInTheDocument();
  });

  it('NewChatSheet shows billing, blocks Start without a key, and sends billingMode when ready', async () => {
    const onCreate = vi.fn();
    render(
      <NewChatSheet
        projects={projects}
        onClose={() => {}}
        onCreate={onCreate}
        onGetNativeConfig={async () => ({ billingMode: 'api-key' })}
        onGetProviderKeys={async () => keys(false)}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /^native$/i }));
    expect(
      await screen.findByText(/No API key — add it in Settings › Models/),
    ).toBeInTheDocument();
    const billing = screen.getByRole('group', { name: 'Billing' });
    expect(billing.className).toContain('whitespace-nowrap');
    expect(screen.getByRole('button', { name: 'Start Chat' })).toBeDisabled();

    fireEvent.click(within(billing).getByRole('button', { name: 'Local' }));
    expect(screen.getByRole('button', { name: 'Start Chat' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Start Chat' }));
    expect(onCreate).toHaveBeenCalledWith(
      expect.objectContaining({ agent: 'native', cwd: projects[0].path, billingMode: 'local' }),
    );
  });

  it('ChatSettingsBar shows a read-only billing chip, uses billingMode for models, and hides Effort/Commands', async () => {
    const listModels = vi.fn().mockResolvedValue({
      agent: 'native',
      models: [{ value: 'qwen3:14b', label: 'Qwen 3', group: 'Native' }],
    });
    let request: { sheet: 'models' | 'options'; seq: number } | null = null;
    const { rerender } = render(
      <ChatSettingsBar
        client={{ listModels, updateSession: vi.fn() } as unknown as ShellGuiClient}
        sessionId="s1"
        agent="native"
        initialChrome={false}
        initialBillingMode="local"
        disabled={false}
        onError={() => {}}
        openRequest={request}
      />,
    );

    // The billing chip is shown inside Options, not inline.
    expect(screen.queryByRole('img', { name: 'Billing: Local' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Commands' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /^model:/i }));
    await waitFor(() =>
      expect(listModels).toHaveBeenCalledWith('native', { billingMode: 'local' }),
    );

    request = { sheet: 'options', seq: 1 };
    rerender(
      <ChatSettingsBar
        client={{ listModels, updateSession: vi.fn() } as unknown as ShellGuiClient}
        sessionId="s1"
        agent="native"
        initialChrome={false}
        initialBillingMode="local"
        disabled={false}
        onError={() => {}}
        openRequest={request}
      />,
    );
    const options = await screen.findByRole('dialog', { name: 'Options' });
    expect(within(options).getByRole('img', { name: 'Billing: Local' })).toHaveTextContent('Local');
    expect(within(options).queryByText('Effort')).not.toBeInTheDocument();
    expect(within(options).queryByRole('switch', { name: 'Chrome' })).not.toBeInTheDocument();
    expect(within(options).queryByRole('group', { name: 'Permission mode' })).not.toBeInTheDocument();
    expect(within(options).getByRole('switch', { name: 'Safe mode' })).toBeInTheDocument();
  });

  it('ChatSettingsBar shows a friendly message when native models fail to load', async () => {
    const listModels = vi.fn().mockRejectedValue(new Error('boom 500'));
    render(
      <ChatSettingsBar
        client={{ listModels, updateSession: vi.fn() } as unknown as ShellGuiClient}
        sessionId="s1"
        agent="native"
        initialChrome={false}
        disabled={false}
        onError={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /^model:/i }));
    expect(
      await screen.findByText('Models unavailable — you can still use the default model.'),
    ).toBeInTheDocument();
    expect(screen.queryByText('boom 500')).not.toBeInTheDocument();
  });

  it('useNativeBilling loads config after Native -> other agent -> Native with a pending request', async () => {
    let resolveFirst: (v: unknown) => void = () => {};
    const getConfig = vi
      .fn()
      .mockImplementationOnce(() => new Promise((r) => (resolveFirst = r)))
      .mockResolvedValue({ billingMode: 'local' });
    const { result, rerender } = renderHook(
      ({ agent }: { agent: 'native' | 'claude' }) =>
        useNativeBilling({ agent, onGetNativeConfig: getConfig as never }),
      { initialProps: { agent: 'native' as 'native' | 'claude' } },
    );
    rerender({ agent: 'claude' });
    rerender({ agent: 'native' });
    await waitFor(() => expect(result.current.billingMode).toBe('local'));
    expect(getConfig).toHaveBeenCalledTimes(2);
    await act(async () => {
      resolveFirst({ billingMode: 'api-key' });
    });
    expect(result.current.billingMode).toBe('local');
  });
});
