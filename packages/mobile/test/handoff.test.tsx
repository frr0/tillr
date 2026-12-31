import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { runSlash } from './slashHelpers';
import type { ChatMessage } from '@tillr/shared';
import type { TillrClient } from '../src/api/client';
import { ChatScreen } from '../src/screens/ChatScreen';
import {
  HANDOFF_MAX_REPLY_CHARS,
  buildHandoffContext,
  buildHandoffPrompt,
  lastReplyHitUsageLimit,
  looksLikeUsageLimit,
  parseHandoffContext,
} from '../src/handoff';
import { agentSubscription } from '../src/agents';

const msg = (role: 'user' | 'assistant', text: string, id = `${role}-${text.length}`): ChatMessage => ({
  id,
  role,
  text,
  createdAt: '2026-12-16T09:00:00Z',
});

function mockClient(listModels?: ReturnType<typeof vi.fn>) {
  const sendMessage = vi.fn().mockResolvedValue({ ok: true });
  const client = {
    sendMessage,
    cancelTurn: vi.fn(),
    listModels: listModels ?? vi.fn().mockResolvedValue({ agent: 'agy', models: [] }),
    connectStream: vi.fn((_s: string, _n: number, h: { onStatus?: (s: string) => void }) => {
      h.onStatus?.('connected');
      return { close: vi.fn() };
    }),
  } as unknown as TillrClient;
  return { client, sendMessage };
}

describe('handoff helpers', () => {
  it('detects usage-limit replies like the desktop client', () => {
    expect(looksLikeUsageLimit('Claude AI usage limit reached|1765900800')).toBe(true);
    expect(looksLikeUsageLimit("You've hit your limit · resets 3pm")).toBe(true);
    expect(looksLikeUsageLimit('[Error: RESOURCE_EXHAUSTED: quota]')).toBe(true);
    expect(looksLikeUsageLimit('Fixed the limit check in parser.rs')).toBe(false);
    expect(looksLikeUsageLimit('Added a rate limit to the API client.')).toBe(false);
    const longReply = `It matches phrases like "usage limit" and "rate limit". ${'More explanation. '.repeat(30)}`;
    expect(looksLikeUsageLimit(longReply)).toBe(false);
    expect(lastReplyHitUsageLimit([msg('assistant', 'usage limit reached'), msg('user', 'ok')])).toBe(true);
    expect(lastReplyHitUsageLimit([msg('assistant', 'usage limit reached'), msg('assistant', 'done')])).toBe(false);
  });

  it('parses only the known top-level headings of the handoff context', () => {
    const ctx = buildHandoffContext([
      msg('user', 'fix it'),
      msg('assistant', '## Foo\n\ndetails\n\n## Last words\nbye'),
    ]);
    expect(parseHandoffContext(ctx)).toEqual({
      request: 'fix it',
      reply: '## Foo\n\ndetails\n\n## Last words\nbye',
    });
    expect(parseHandoffContext(buildHandoffContext([msg('user', 'only')]))).toEqual({
      request: 'only',
      reply: undefined,
    });
    expect(parseHandoffContext('free text')).toBeNull();
  });

  it('leaves the daemon handoff-note turn out of the carried context', () => {
    const ctx = buildHandoffContext([
      msg('user', 'real request'),
      msg('assistant', 'real reply'),
      { ...msg('user', 'write a handoff note'), source: 'handoff' },
      msg('assistant', 'NOTE body'),
    ]);
    expect(ctx).toContain('real request');
    expect(ctx).toContain('real reply');
    expect(ctx).not.toContain('handoff note');
    expect(ctx).not.toContain('NOTE body');
  });

  it('describes the subscription behind each harness', () => {
    expect(agentSubscription('agy')).toBe('Google Antigravity · Gemini subscription');
    expect(agentSubscription('claude')).toBe('Claude subscription · Claude Code');
    expect(agentSubscription('opencode')).toBe('OpenCode free');
    expect(agentSubscription('codex')).toBe('ChatGPT / OpenAI');
    expect(agentSubscription('copilot')).toBe('GitHub Copilot');
    expect(agentSubscription('kimi')).toBe('Kimi Code subscription');
    expect(agentSubscription('grok')).toBe('Grok Build subscription');
    expect(agentSubscription('mistral')).toBe('Mistral Vibe subscription');
    expect(agentSubscription('native')).toBe('API key or local model');
  });

  it('builds the handoff prompt with the next request and a git hint', () => {
    const p = buildHandoffPrompt('claude', '/p', '## Last user request\n\nfix bug', 'add tests');
    expect(p).toContain('(claude)');
    expect(p).toContain('git status');
    expect(p).toContain('<previous_conversation>\n## Last user request\n\nfix bug\n</previous_conversation>');
    expect(p.endsWith('My next request:\n\nadd tests')).toBe(true);
  });

  it('keeps only the last request and last meaningful reply', () => {
    const ctx = buildHandoffContext([
      msg('user', 'OLD request'),
      msg('assistant', 'OLD reply'),
      msg('user', 'new request'),
      msg('assistant', 'Edited foo.ts, tests pass.'),
      msg('user', 'now refactor'),
      msg('assistant', 'Claude AI usage limit reached'),
    ]);
    expect(ctx).toContain('now refactor');
    expect(ctx).toContain('Edited foo.ts, tests pass.');
    expect(ctx).not.toContain('OLD');
    expect(ctx).not.toContain('usage limit');

    const long = buildHandoffContext([msg('assistant', 'é'.repeat(HANDOFF_MAX_REPLY_CHARS + 10) + 'TAIL')]);
    expect(long).toContain('[...truncated]');
    expect(long.endsWith('TAIL')).toBe(true);
    expect(buildHandoffContext([])).toBe('');
  });
});

const radio = (name: string | RegExp) => screen.getByRole('radio', { name });
const agentRadio = (label: string) => radio(new RegExp(`^${label},`));
const continueButton = () => screen.getByRole('button', { name: 'Continue' });
const nextRequestField = () => screen.getByLabelText('What to do next (optional)');
const openFromMenu = () => {
  fireEvent.click(screen.getByRole('button', { name: 'More options' }));
  fireEvent.click(screen.getByRole('button', { name: 'Handoff…' }));
};

describe('ChatScreen handoff', () => {
  it('opens quick carry-over from the composer chip with no agent chosen, then sends', async () => {
    const { client } = mockClient();
    const onHandoff = vi.fn().mockResolvedValue(undefined);
    render(
      <ChatScreen
        client={client}
        sessionId="s1"
        agent="claude"
        cwd="/home/me/proj"
        projectName="proj"
        title="t"
        initialMessages={[msg('user', 'fix the bug'), msg('assistant', 'Edited foo.ts, tests pass.')]}
        onBack={() => {}}
        onHandoff={onHandoff}
      />,
    );

    expect(screen.queryByRole('img', { name: 'Agent: claude' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Subscription: Claude Code$/ }));
    expect(screen.getByRole('heading', { name: 'Handoff' })).toBeInTheDocument();
    const agents = screen.getByRole('radiogroup', { name: 'Agent' });
    expect(within(agents).getAllByRole('radio')).toHaveLength(9);
    for (const option of within(agents).getAllByRole('radio')) expect(option).not.toBeChecked();
    expect(screen.getByText('Google Antigravity · Gemini subscription')).toBeInTheDocument();
    expect(screen.getByText('OpenCode free')).toBeInTheDocument();
    expect(radio('Quick carry-over')).toBeChecked();
    expect(radio('Summary note')).toBeDisabled();
    expect(screen.getByText('Last request and reply, no extra tokens')).toBeInTheDocument();
    expect(screen.getByText('The agent writes a short note')).toBeInTheDocument();
    expect(continueButton()).toBeDisabled();

    const preview = screen.getByTestId('handoff-context-preview');
    expect(preview).toHaveTextContent('fix the bug');
    expect(preview).toHaveTextContent('Edited foo.ts, tests pass.');
    expect(within(preview).getByText('Last user request')).toBeInTheDocument();
    expect(within(preview).getByText('Last assistant reply')).toBeInTheDocument();
    expect(preview).not.toHaveTextContent('## Last');

    fireEvent.change(nextRequestField(), { target: { value: 'run the tests' } });
    fireEvent.click(agentRadio('Antigravity'));
    expect(agentRadio('Antigravity')).toBeChecked();
    expect(nextRequestField()).toHaveValue('run the tests');
    expect(onHandoff).not.toHaveBeenCalled();

    fireEvent.click(continueButton());
    await waitFor(() => expect(onHandoff).toHaveBeenCalledTimes(1));
    const [target, prompt] = onHandoff.mock.calls[0];
    expect(target).toBe('agy');
    expect(prompt).toContain('`/home/me/proj`');
    expect(prompt).toContain('<previous_conversation>');
    expect(prompt).toContain('fix the bug');
    expect(prompt).toContain('Edited foo.ts, tests pass.');
    expect(prompt.endsWith('My next request:\n\nrun the tests')).toBe(true);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('allows quick carry-over to the current agent', async () => {
    const { client } = mockClient();
    const onHandoff = vi.fn().mockResolvedValue(undefined);
    render(
      <ChatScreen
        client={client}
        sessionId="s1"
        agent="claude"
        projectName="proj"
        title="t"
        initialMessages={[msg('user', 'fix'), msg('assistant', 'done')]}
        onBack={() => {}}
        onHandoff={onHandoff}
      />,
    );
    runSlash('sub');
    expect(radio('Quick carry-over')).toBeChecked();
    expect(continueButton()).toBeDisabled();
    fireEvent.click(agentRadio('Claude Code'));
    fireEvent.click(continueButton());
    await waitFor(() => expect(onHandoff).toHaveBeenCalledTimes(1));
    expect(onHandoff.mock.calls[0][0]).toBe('claude');
  });

  it.each(['handoff', 'handoff-note'])(
    'opens /%s with the current agent and Summary note',
    (command) => {
      const { client } = mockClient();
      render(
        <ChatScreen
          client={client}
          sessionId="s1"
          agent="codex"
          projectName="proj"
          title="t"
          initialMessages={[msg('user', 'fix'), msg('assistant', 'done')]}
          onBack={() => {}}
          onHandoff={vi.fn()}
          onHandoffCompleted={vi.fn()}
        />,
      );
      runSlash(command);
      expect(agentRadio('Codex')).toBeChecked();
      expect(radio('Summary note')).toBeChecked();
      expect(screen.queryByTestId('handoff-context-preview')).not.toBeInTheDocument();
      expect(continueButton()).toBeEnabled();
    },
  );

  it('keeps the agent icon non-interactive without a handoff row', () => {
    const { client } = mockClient();
    render(
      <ChatScreen
        client={client}
        sessionId="s1"
        agent="claude"
        projectName="proj"
        title="t"
        initialMessages={[msg('user', 'hi'), msg('assistant', 'hello')]}
        onBack={() => {}}
      />,
    );
    expect(screen.getByRole('img', { name: 'Agent: claude' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Subscription:/ })).not.toBeInTheDocument();
  });

  it('opens quick carry-over from the limit banner without sending immediately', () => {
    const { client } = mockClient();
    const onHandoff = vi.fn().mockResolvedValue(undefined);
    render(
      <ChatScreen
        client={client}
        sessionId="s1"
        agent="claude"
        projectName="proj"
        title="t"
        initialMessages={[msg('user', 'fix the bug'), msg('assistant', 'Claude AI usage limit reached')]}
        onBack={() => {}}
        onHandoff={onHandoff}
      />,
    );

    expect(
      screen.getByText('claude seems to be out of credits. Continue this chat with another subscription?'),
    ).toBeInTheDocument();
    // The header entry lives in the overflow menu; only the banner button is visible.
    expect(screen.queryByRole('button', { name: 'Handoff…' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Continue with another subscription' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(radio('Quick carry-over')).toBeChecked();
    for (const option of within(screen.getByRole('radiogroup', { name: 'Agent' })).getAllByRole('radio')) {
      expect(option).not.toBeChecked();
    }
    expect(continueButton()).toBeDisabled();
    expect(onHandoff).not.toHaveBeenCalled();
  });

  it('still sends when the next request is left empty', async () => {
    const { client } = mockClient();
    const onHandoff = vi.fn().mockResolvedValue(undefined);
    render(
      <ChatScreen
        client={client}
        sessionId="s1"
        agent="opencode"
        cwd="/home/me/proj"
        projectName="proj"
        title="t"
        initialMessages={[msg('user', 'do x'), msg('assistant', 'done')]}
        onBack={() => {}}
        onHandoff={onHandoff}
      />,
    );

    openFromMenu();
    // Without a daemon handoff the menu falls back to quick carry-over, same agent preselected.
    expect(agentRadio('OpenCode')).toBeChecked();
    expect(radio('Quick carry-over')).toBeChecked();
    fireEvent.click(agentRadio('Claude Code'));
    fireEvent.click(continueButton());
    await waitFor(() => expect(onHandoff).toHaveBeenCalledTimes(1));
    const [target, prompt] = onHandoff.mock.calls[0];
    expect(target).toBe('claude');
    expect(prompt).toContain('`/home/me/proj`');
    expect(prompt).not.toContain('My next request');
    expect(prompt.endsWith('If nothing is left, wait for my next request.')).toBe(true);
  });

  it('shows the error in the chat when the new session cannot start', async () => {
    const { client } = mockClient();
    const onHandoff = vi.fn().mockRejectedValue(new Error('claude not installed'));
    render(
      <ChatScreen
        client={client}
        sessionId="s1"
        agent="agy"
        projectName="proj"
        title="t"
        initialMessages={[msg('user', 'hi'), msg('assistant', 'hello')]}
        onBack={() => {}}
        onHandoff={onHandoff}
      />,
    );
    expect(screen.queryByText(/out of credits\. Continue/i)).not.toBeInTheDocument();
    openFromMenu();
    fireEvent.click(agentRadio('Claude Code'));
    fireEvent.click(continueButton());
    expect(await screen.findByText('claude not installed')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('sends the initial handoff prompt once on mount', async () => {
    const { client, sendMessage } = mockClient();
    render(
      <ChatScreen
        client={client}
        sessionId="s2"
        agent="agy"
        projectName="proj"
        title="Continued from claude"
        initialMessages={[]}
        onBack={() => {}}
        initialPrompt="[Handoff] hello"
      />,
    );
    await waitFor(() => expect(sendMessage).toHaveBeenCalledWith('s2', '[Handoff] hello'));
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });
});

describe('HandoffSheet model choice', () => {
  const renderChat = (client: TillrClient, onHandoff: ReturnType<typeof vi.fn>) =>
    render(
      <ChatScreen
        client={client}
        sessionId="s1"
        agent="claude"
        cwd="/home/me/proj"
        projectName="proj"
        title="t"
        initialMessages={[msg('user', 'fix'), msg('assistant', 'done')]}
        onBack={() => {}}
        onHandoff={onHandoff}
      />,
    );
  const openTarget = () => {
    fireEvent.click(screen.getByRole('button', { name: /^Subscription:/ }));
    fireEvent.click(agentRadio('Antigravity'));
  };

  it('lists the target models, filters them and passes the chosen one to onHandoff', async () => {
    const listModels = vi.fn().mockResolvedValue({
      agent: 'agy',
      models: [
        { value: 'm-pro', label: 'Model Pro', group: 'g' },
        { value: 'm-flash', label: 'Model Flash', group: 'g' },
      ],
    });
    const { client } = mockClient(listModels);
    const onHandoff = vi.fn().mockResolvedValue(undefined);
    renderChat(client, onHandoff);
    openTarget();
    await waitFor(() => expect(listModels).toHaveBeenCalledWith('agy'));
    const row = within(screen.getByRole('dialog')).getByRole('button', { name: 'Model: Default' });
    await waitFor(() => expect(screen.queryByText('Loading models...')).not.toBeInTheDocument());
    fireEvent.click(row);
    expect(screen.getByText('Model Pro')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Filter models'), { target: { value: 'flash' } });
    expect(screen.queryByText('Model Pro')).not.toBeInTheDocument();
    fireEvent.click(radio(/Model Flash/));
    expect(screen.getByRole('button', { name: 'Model: Model Flash' })).toBeInTheDocument();
    fireEvent.click(continueButton());
    await waitFor(() => expect(onHandoff).toHaveBeenCalledTimes(1));
    expect(onHandoff.mock.calls[0][2]).toBe('m-flash');
  });

  it('shows the error and keeps the default model when loading fails', async () => {
    const listModels = vi.fn().mockRejectedValue(new Error('boom'));
    const { client } = mockClient(listModels);
    const onHandoff = vi.fn().mockResolvedValue(undefined);
    renderChat(client, onHandoff);
    openTarget();
    expect(await screen.findByText('boom')).toBeInTheDocument();
    expect(within(screen.getByRole('dialog')).getByRole('button', { name: 'Model: Default' })).toBeInTheDocument();
    fireEvent.click(continueButton());
    await waitFor(() => expect(onHandoff).toHaveBeenCalledTimes(1));
    expect(onHandoff.mock.calls[0][2]).toBeUndefined();
  });

  it('goes back from the picker keeping agent and request, and Default resets the model', async () => {
    const listModels = vi.fn().mockResolvedValue({
      agent: 'agy',
      models: [{ value: 'm-pro', label: 'Model Pro', group: 'g' }],
    });
    const { client } = mockClient(listModels);
    const onHandoff = vi.fn().mockResolvedValue(undefined);
    renderChat(client, onHandoff);
    openTarget();
    fireEvent.change(nextRequestField(), { target: { value: 'go on' } });
    await waitFor(() => expect(listModels).toHaveBeenCalled());
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Model: Default' }));
    expect(screen.getByText('Choose model')).toBeInTheDocument();
    expect(screen.getByText('Model for Antigravity')).toBeInTheDocument();
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Back' }));
    expect(nextRequestField()).toHaveValue('go on');
    expect(agentRadio('Antigravity')).toBeChecked();

    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Model: Default' }));
    fireEvent.click(await screen.findByText('Model Pro'));
    expect(screen.getByRole('button', { name: 'Model: Model Pro' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Model: Model Pro' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByText('Default'));
    fireEvent.click(continueButton());
    await waitFor(() => expect(onHandoff).toHaveBeenCalledTimes(1));
    expect(onHandoff.mock.calls[0][2]).toBeUndefined();
  });

  it('resets the model when the agent changes', async () => {
    const listModels = vi.fn().mockResolvedValue({
      agent: 'agy',
      models: [{ value: 'm-pro', label: 'Model Pro', group: 'g' }],
    });
    const { client } = mockClient(listModels);
    renderChat(client, vi.fn());
    openTarget();
    await waitFor(() => expect(listModels).toHaveBeenCalled());
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Model: Default' }));
    fireEvent.click(await screen.findByText('Model Pro'));
    fireEvent.click(agentRadio('Codex'));
    expect(within(screen.getByRole('dialog')).getByRole('button', { name: 'Model: Default' })).toBeInTheDocument();
  });
});
