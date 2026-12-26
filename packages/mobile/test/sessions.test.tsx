import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { SessionsScreen } from '../src/screens/SessionsScreen';

describe('SessionsScreen', () => {
  const conversations = [
    {
      id: 'c1',
      agent: 'agy' as const,
      title: 'Refactor auth middleware',
      cwd: '/home/user/projects/app1',
      updatedAt: '2026-12-14T10:00:00Z',
      running: true,
    },
    {
      id: 'c2',
      agent: 'claude' as const,
      title: 'Add unit tests',
      cwd: '/home/user/projects/app2',
      updatedAt: '2026-12-14T09:00:00Z',
      running: false,
    },
  ];

  const projects = [
    { name: 'app1', path: '/home/user/projects/app1' },
    { name: 'app2', path: '/home/user/projects/app2' },
  ];

  it('filters conversations by agent chip and starts a new chat from NewChatSheet', () => {
    const onCreateSession = vi.fn();
    render(
      <SessionsScreen
        conversations={conversations}
        projects={projects}
        loading={false}
        onRefresh={() => {}}
        onOpenConversation={() => {}}
        onCreateSession={onCreateSession}
        onOpenSettings={() => {}}
      />,
    );

    expect(screen.getByText('Refactor auth middleware')).toBeInTheDocument();
    expect(screen.getByText('Add unit tests')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /^claude$/i }));
    expect(screen.queryByText('Refactor auth middleware')).not.toBeInTheDocument();
    expect(screen.getByText('Add unit tests')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /new chat/i }));
    const dialog = screen.getByRole('dialog', { name: /new agent session/i });
    fireEvent.click(within(dialog).getByRole('button', { name: /^claude$/i }));
    fireEvent.click(within(dialog).getByRole('button', { name: /start chat/i }));

    expect(onCreateSession).toHaveBeenCalledWith({
      agent: 'claude',
      cwd: '/home/user/projects/app1',
      permissionMode: 'auto',
    });
  });

  it('filters conversations by search text and has no project filter', () => {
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

    expect(screen.queryByRole('button', { name: /filter by project/i })).not.toBeInTheDocument();
    const searchInput = screen.getByPlaceholderText(/search chats or projects/i);
    fireEvent.change(searchInput, { target: { value: 'unit tests' } });
    expect(screen.queryByText('Refactor auth middleware')).not.toBeInTheDocument();
    expect(screen.getByText('Add unit tests')).toBeInTheDocument();
  });

  it('passes launch options (Lite preset and custom toggles) from NewChatSheet', () => {
    const onCreateSession = vi.fn();
    render(
      <SessionsScreen
        conversations={conversations}
        projects={projects}
        loading={false}
        onRefresh={() => {}}
        onOpenConversation={() => {}}
        onCreateSession={onCreateSession}
        onOpenSettings={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /new chat/i }));
    const dialog = screen.getByRole('dialog', { name: /new agent session/i });
    expect(within(dialog).queryByRole('button', { name: /configure/i })).not.toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: /^mcp:/i })).not.toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: /^lite$/i }));
    fireEvent.click(within(dialog).getByRole('switch', { name: /safe mode/i }));
    fireEvent.click(within(dialog).getByRole('button', { name: /start chat/i }));

    expect(onCreateSession).toHaveBeenCalledWith({
      agent: 'agy',
      cwd: '/home/user/projects/app1',
      permissionMode: undefined,
      effort: 'low',
      disableSkills: true,
      safeMode: true,
      enabledMcps: [],
    });
  });

  it('shows the background tasks an idle chat is waiting on', () => {
    render(
      <SessionsScreen
        conversations={[
          { ...conversations[1], backgroundTasks: 2 },
          { ...conversations[0], backgroundTasks: 1 },
        ]}
        projects={projects}
        loading={false}
        onRefresh={() => {}}
        onOpenConversation={() => {}}
        onCreateSession={() => {}}
        onOpenSettings={() => {}}
      />,
    );
    expect(screen.getByText('Waiting on 2 background tasks')).toHaveClass('text-amber-400');
    expect(screen.queryByText('Waiting on 1 background task')).not.toBeInTheDocument();
  });
});
