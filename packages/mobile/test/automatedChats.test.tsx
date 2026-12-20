import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import type { ConversationSummary } from '@shellgui/shared';
import { ChatsDrawer } from '../src/components/ChatsDrawer';
import { splitAutomated } from '../src/chatGroups';
import { groupProjects } from '../src/projectSections';

const conv = (id: string, over: Partial<ConversationSummary> = {}): ConversationSummary => ({
  id,
  agent: 'claude',
  cwd: '/home/u/proj',
  title: `Title ${id}`,
  updatedAt: new Date().toISOString(),
  running: false,
  ...over,
});

function drawer(conversations: ConversationSummary[], activeConversationId?: string) {
  return render(
    <ChatsDrawer
      open
      conversations={conversations}
      activeConversationId={activeConversationId}
      loading={false}
      onClose={() => {}}
      onNewChat={() => {}}
      onOpenConversation={() => {}}
      onRefresh={() => {}}
      onOpenSettings={() => {}}
    />,
  );
}

describe('splitAutomated', () => {
  it('keeps running and open automated chats in the normal list', () => {
    const list = [
      conv('a'),
      conv('b', { automated: true }),
      conv('c', { automated: true, running: true }),
      conv('d', { automated: true, runningSubagents: 2 }),
      conv('e', { automated: true }),
    ];
    const { normal, automated } = splitAutomated(list, 'e');
    expect(normal.map((c) => c.id)).toEqual(['a', 'c', 'd', 'e']);
    expect(automated.map((c) => c.id)).toEqual(['b']);
  });
});

describe('ChatsDrawer automated group', () => {
  it('hides the group when there are no automated chats', () => {
    drawer([conv('a')]);
    expect(screen.queryByText(/Automated/)).not.toBeInTheDocument();
  });

  it('collapses automated chats by default and expands on click', () => {
    drawer([conv('a'), conv('b', { automated: true })]);
    expect(screen.getByRole('button', { name: /Title a/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Title b/ })).not.toBeInTheDocument();
    const header = screen.getByRole('button', { name: 'Automated (1)' });
    expect(header).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(header);
    expect(header).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('button', { name: /Title b/ })).toBeInTheDocument();
    fireEvent.click(header);
    expect(screen.queryByRole('button', { name: /Title b/ })).not.toBeInTheDocument();
  });

  it('excludes automated chats from the show-older count and limits the expanded group', () => {
    const normal = Array.from({ length: 17 }, (_, i) => conv(`n${i}`));
    const auto = Array.from({ length: 20 }, (_, i) => conv(`z${i}`, { automated: true }));
    drawer([...normal, ...auto]);
    expect(screen.getByRole('button', { name: 'Show older (2 more)' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Automated (20)' }));
    expect(screen.getAllByRole('button', { name: /Title z/ })).toHaveLength(15);
    fireEvent.click(screen.getByRole('button', { name: 'Show older (5 more)' }));
    expect(screen.getAllByRole('button', { name: /Title z/ })).toHaveLength(20);
  });

  it('keeps running and open automated chats in the main list', () => {
    drawer([conv('r', { automated: true, running: true }), conv('o', { automated: true }), conv('x', { automated: true })], 'o');
    expect(screen.getByRole('button', { name: /Title r/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Title o/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Automated (1)' })).toBeInTheDocument();
  });

  it('still finds automated chats when searching', () => {
    drawer([conv('a'), conv('b', { automated: true, title: 'Reply OK only.' })]);
    fireEvent.change(screen.getByPlaceholderText('Search chats or projects...'), { target: { value: 'reply ok' } });
    expect(screen.getByRole('button', { name: /Reply OK only/ })).toBeInTheDocument();
  });

  it('does not toggle the header while a search forces the group open, and skips automated-only projects', () => {
    drawer([
      conv('a'),
      conv('b', { automated: true, title: 'Probe b', cwd: '/tmp/cap' }),
    ]);
    fireEvent.change(screen.getByPlaceholderText('Search chats or projects...'), { target: { value: 'probe' } });
    fireEvent.click(screen.getByRole('button', { name: 'Automated (1)' }));
    fireEvent.change(screen.getByPlaceholderText('Search chats or projects...'), { target: { value: '' } });
    // The click during search must not have left the group expanded.
    expect(screen.queryByRole('button', { name: /Probe b/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Automated (1)' })).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(screen.getByRole('button', { name: 'Filter by project' }));
    const picker = screen.getByRole('dialog', { name: 'Filter by project' });
    expect(picker).toHaveTextContent('proj');
    expect(picker).not.toHaveTextContent('cap');
  });

  it('shows the group even when every chat is automated', () => {
    drawer([conv('b', { automated: true })]);
    expect(screen.queryByText('No chats found')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Automated (1)' })).toBeInTheDocument();
  });
});

describe('groupProjects', () => {
  it('ignores automated chats when ranking recent projects', () => {
    const projects = [
      { name: 'a', path: '/p/a' },
      { name: 'b', path: '/p/b' },
    ];
    const s = groupProjects(projects, [
      { cwd: '/p/a', updatedAt: '2026-01-01T00:00:00Z' },
      { cwd: '/p/b', updatedAt: '2026-02-01T00:00:00Z', automated: true },
    ]);
    expect(s.recent.map((p) => p.name)).toEqual(['a']);
  });
});
