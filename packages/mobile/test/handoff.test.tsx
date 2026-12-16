import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import type { ChatMessage } from '@shellgui/shared';
import type { ShellGuiClient } from '../src/api/client';
import { ChatScreen } from '../src/screens/ChatScreen';
import {
  HANDOFF_MAX_REPLY_CHARS,
  buildHandoffContext,
  buildHandoffPrompt,
  lastReplyHitUsageLimit,
  looksLikeUsageLimit,
  otherAgent,
} from '../src/handoff';

const msg = (role: 'user' | 'assistant', text: string, id = `${role}-${text.length}`): ChatMessage => ({
  id,
  role,
  text,
  createdAt: '2026-12-16T09:00:00Z',
});

function mockClient() {
  const sendMessage = vi.fn().mockResolvedValue({ ok: true });
  const client = {
    sendMessage,
    cancelTurn: vi.fn(),
    connectStream: vi.fn((_s: string, _n: number, h: { onStatus?: (s: string) => void }) => {
      h.onStatus?.('connected');
      return { close: vi.fn() };
    }),
  } as unknown as ShellGuiClient;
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
    expect(otherAgent('claude')).toBe('agy');
    expect(otherAgent('agy')).toBe('claude');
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

describe('ChatScreen handoff', () => {
  it('offers the other agent and passes a prompt with the transcript', async () => {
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
        initialMessages={[msg('user', 'fix the bug'), msg('assistant', 'Claude AI usage limit reached')]}
        onBack={() => {}}
        onHandoff={onHandoff}
      />,
    );

    // Limit banner + header button both target agy.
    expect(screen.getByText(/seems to be out of credits/i)).toBeInTheDocument();
    const buttons = screen.getAllByRole('button', { name: 'Continue with agy' });
    expect(buttons).toHaveLength(2); // header pill + limit banner
    fireEvent.click(buttons[1]);
    await waitFor(() => expect(onHandoff).toHaveBeenCalledTimes(1));
    const [target, prompt] = onHandoff.mock.calls[0];
    expect(target).toBe('agy');
    expect(prompt).toContain('`/home/me/proj`');
    expect(prompt).toContain('fix the bug');
  });

  it('shows the error in the chat when the new session cannot start', async () => {
    const { client } = mockClient();
    const onHandoff = vi.fn().mockRejectedValue(new Error('agy not installed'));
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
    fireEvent.click(screen.getByRole('button', { name: 'Continue with claude' }));
    expect(await screen.findByText('agy not installed')).toBeInTheDocument();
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
