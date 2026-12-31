import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { runSlash } from './slashHelpers';
import type { ConversationSummary } from '@tillr/shared';
import { NewChatPage } from '../src/screens/NewChatPage';
import { SessionsScreen } from '../src/screens/SessionsScreen';
import { QUICK_COMMANDS } from '../src/slashCommands';
import { ChatQuotaPill } from '../src/components/QuotaStrip';
import { agentMeta } from '../src/agents';
import { handoffTargets } from '../src/handoff';
import { extractTapTarget } from '../src/notifications';

const projects = [{ name: 'app1', path: '/home/user/projects/app1' }];

describe('opencode agent', () => {
  it('starts a new chat with agent opencode and the selected model, without launch options', async () => {
    const onStartChat = vi.fn();
    const onListModels = vi.fn().mockResolvedValue({
      models: [{ value: 'deepseek-free', label: 'DeepSeek Free', group: 'OpenCode free', efforts: [] }],
    });
    render(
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

    fireEvent.click(screen.getByRole('button', { name: /^subscription:/i }));
    fireEvent.click(within(screen.getByRole('dialog', { name: /select subscription/i })).getByRole('button', { name: /opencode/i }));
    expect(screen.getByRole('button', { name: /^subscription: opencode$/i })).toHaveAttribute('title', 'OpenCode');

    fireEvent.click(screen.getByRole('button', { name: /^Model:/ }));
    expect(onListModels).toHaveBeenCalledWith('opencode');
    fireEvent.click(await screen.findByText('DeepSeek Free'));

    fireEvent.change(screen.getByPlaceholderText(/message agent/i), { target: { value: 'hi' } });
    fireEvent.click(screen.getByRole('button', { name: /^send$/i }));

    const [req] = onStartChat.mock.calls[0];
    expect(req).toMatchObject({ agent: 'opencode', model: 'deepseek-free' });
    expect(req.permissionMode).toBeUndefined();
    expect(req.effort).toBeUndefined();
    expect(req.enabledMcps).toBeUndefined();
  });

  it('shows only skills, MCPs and the preset in launch options', () => {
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
    fireEvent.click(screen.getByRole('button', { name: /^subscription:/i }));
    fireEvent.click(within(screen.getByRole('dialog', { name: /select subscription/i })).getByRole('button', { name: /opencode/i }));
    runSlash('options');
    const dialog = screen.getByRole('dialog', { name: 'Launch options' });
    expect(within(dialog).getByText('Skills')).toBeInTheDocument();
    expect(within(dialog).getByText('MCP servers')).toBeInTheDocument();
    expect(within(dialog).getByRole('group', { name: 'Preset' })).toBeInTheDocument();
    expect(within(dialog).queryByText('Effort')).not.toBeInTheDocument();
    expect(within(dialog).queryByText('Safe mode')).not.toBeInTheDocument();
    expect(within(dialog).queryByRole('group', { name: 'Permission mode' })).not.toBeInTheDocument();
  });

  it('filters sessions with the OpenCode chip and labels the badge', () => {
    const conv = (id: string, agent: ConversationSummary['agent']): ConversationSummary => ({
      id,
      agent,
      title: `chat-${id}`,
      cwd: '/home/user/projects/app1',
      updatedAt: '2026-12-16T09:00:00Z',
      running: false,
    });
    render(
      <SessionsScreen
        conversations={[conv('1', 'opencode'), conv('2', 'claude')]}
        projects={[{ name: 'app1', path: '/home/user/projects/app1' }]}
        loading={false}
        onRefresh={() => {}}
        onOpenConversation={() => {}}
        onCreateSession={() => {}}
        onOpenSettings={() => {}}
      />,
    );
    expect(screen.getByText('chat-1')).toBeInTheDocument();
    expect(screen.getByText('chat-2')).toBeInTheDocument();
    expect(screen.getAllByTitle('OpenCode').length).toBeGreaterThan(1); // chip + badge

    fireEvent.click(screen.getByRole('button', { name: /^opencode$/i }));
    expect(screen.getByText('chat-1')).toBeInTheDocument();
    expect(screen.queryByText('chat-2')).not.toBeInTheDocument();
  });

  it('has metadata, an empty commands state and no quota pill', () => {
    expect(agentMeta('opencode').label).toBe('OpenCode');
    expect(agentMeta('opencode').text).not.toBe(agentMeta('claude').text);

    expect(QUICK_COMMANDS.opencode).toEqual([]);

    const { container } = render(
      <ChatQuotaPill
        agent="opencode"
        quota={{ fiveHourRemaining: 50, weeklyRemaining: 50 } as never}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('accepts opencode in notification taps and offers every other harness for handoff', () => {
    expect(extractTapTarget({ agent: 'opencode', cwd: '/repo' })).toEqual({
      agent: 'opencode',
      cwd: '/repo',
    });
    expect(handoffTargets('opencode')).toEqual(['agy', 'claude', 'codex', 'copilot', 'kimi', 'grok', 'mistral', 'native']);
    expect(handoffTargets('claude')).toEqual(['agy', 'opencode', 'codex', 'copilot', 'kimi', 'grok', 'mistral', 'native']);
    expect(handoffTargets('agy')).toEqual(['claude', 'opencode', 'codex', 'copilot', 'kimi', 'grok', 'mistral', 'native']);
    expect(handoffTargets('codex')).toEqual(['agy', 'claude', 'opencode', 'copilot', 'kimi', 'grok', 'mistral', 'native']);
    expect(handoffTargets('native')).toEqual(['agy', 'claude', 'opencode', 'codex', 'copilot', 'kimi', 'grok', 'mistral']);
  });
});
