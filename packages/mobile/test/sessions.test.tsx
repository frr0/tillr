import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { SessionsScreen } from '../src/screens/SessionsScreen';

describe('SessionsScreen', () => {
  const conversations = [
    {
      id: 'c1',
      agent: 'agy' as const,
      title: 'Refactor auth middleware',
      cwd: '/home/francesco/Progetti/app1',
      updatedAt: '2026-12-14T10:00:00Z',
      running: true,
    },
    {
      id: 'c2',
      agent: 'claude' as const,
      title: 'Add unit tests',
      cwd: '/home/francesco/Progetti/app2',
      updatedAt: '2026-12-14T09:00:00Z',
      running: false,
    },
  ];

  const projects = [
    { name: 'app1', path: '/home/francesco/Progetti/app1' },
    { name: 'app2', path: '/home/francesco/Progetti/app2' },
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
      cwd: '/home/francesco/Progetti/app1',
      permissionMode: 'auto',
    });
  });

  it('filters conversations by search text and project selector', () => {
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

    const projectSelect = screen.getByLabelText(/filter by project/i);
    fireEvent.change(projectSelect, { target: { value: 'app1' } });
    expect(screen.getByText('Refactor auth middleware')).toBeInTheDocument();
    expect(screen.queryByText('Add unit tests')).not.toBeInTheDocument();

    fireEvent.change(projectSelect, { target: { value: '' } });
    const searchInput = screen.getByPlaceholderText(/search chats or projects/i);
    fireEvent.change(searchInput, { target: { value: 'unit tests' } });
    expect(screen.queryByText('Refactor auth middleware')).not.toBeInTheDocument();
    expect(screen.getByText('Add unit tests')).toBeInTheDocument();
  });
});
