import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { runSlash } from './slashHelpers';
import { NewChatPage } from '../src/screens/NewChatPage';
import { ChatsDrawer } from '../src/components/ChatsDrawer';

describe('Desktop-style NewChatPage & ChatsDrawer', () => {
  const projects = [
    { name: 'app1', path: '/home/francesco/Progetti/app1' },
    { name: 'app2', path: '/home/francesco/Progetti/app2' },
  ];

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

  it('opens drawer when tapping the top-left H logo and starts a chat directly from the composer', () => {
    const onOpenDrawer = vi.fn();
    const onStartChat = vi.fn();

    render(
      <NewChatPage
        projects={projects}
        loading={false}
        onOpenDrawer={onOpenDrawer}
        onRefresh={() => {}}
        onOpenSettings={() => {}}
        onStartChat={onStartChat}
      />,
    );

    // Top-left H logo opens the chats drawer
    fireEvent.click(screen.getByRole('button', { name: /open chats/i }));
    expect(onOpenDrawer).toHaveBeenCalledTimes(1);

    // Pick project folder app2
    fireEvent.click(screen.getByRole('button', { name: /select project folder/i }));
    const folderDialog = screen.getByRole('dialog', { name: /project folder/i });
    fireEvent.click(within(folderDialog).getByRole('button', { name: 'app2' }));

    // Pick claude agent + Lite preset
    fireEvent.click(screen.getByRole('button', { name: /^subscription:/i }));
    fireEvent.click(within(screen.getByRole('dialog', { name: /select subscription/i })).getByRole('button', { name: /claude code/i }));
    runSlash('options');
    fireEvent.click(screen.getByRole('button', { name: /^lite$/i }));

    // Type prompt and send
    const input = screen.getByPlaceholderText(/message agent/i);
    fireEvent.change(input, { target: { value: 'Fix the failing tests' } });
    fireEvent.click(screen.getByRole('button', { name: /^send$/i }));

    expect(onStartChat).toHaveBeenCalledWith(
      {
        agent: 'claude',
        cwd: '/home/francesco/Progetti/app2',
        permissionMode: 'auto',
        effort: 'low',
        disableSkills: true,
        enabledMcps: [],
      },
      'Fix the failing tests',
      undefined,
    );
  });

  it('preselects General once the daemon reports it and lists it before the projects', () => {
    const onStartChat = vi.fn();
    const props = {
      loading: false,
      onOpenDrawer: () => {},
      onRefresh: () => {},
      onOpenSettings: () => {},
      onStartChat,
    };
    const generalDir = '/home/francesco/.local/share/shellgui/General';
    const { rerender } = render(<NewChatPage {...props} projects={[]} />);
    rerender(<NewChatPage {...props} projects={projects} generalDir={generalDir} />);

    fireEvent.change(screen.getByPlaceholderText(/message agent/i), {
      target: { value: 'Why did my PC crash?' },
    });
    fireEvent.click(screen.getByRole('button', { name: /^send$/i }));
    expect(onStartChat.mock.calls[0][0].cwd).toBe(generalDir);

    fireEvent.click(screen.getByRole('button', { name: /select project folder/i }));
    const dialog = screen.getByRole('dialog', { name: /project folder/i });
    const rows = within(dialog).getAllByRole('button', { name: /general|app\d/i });
    expect(rows.map((r) => r.textContent)).toEqual(['GeneralNo project', 'app1', 'app2']);

    fireEvent.change(within(dialog).getByPlaceholderText(/search project folder/i), {
      target: { value: 'app2' },
    });
    expect(within(dialog).queryByRole('button', { name: /general/i })).not.toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'app2' }));
    expect(screen.getByRole('button', { name: /select project folder/i })).toHaveTextContent('app2');
  });

  it('groups the folder picker into Pinned, Recent and All projects and toggles pins', async () => {
    const onTogglePin = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined);
    render(
      <NewChatPage
        projects={[...projects, { name: 'app3', path: '/home/francesco/Progetti/app3', pinned: true }]}
        conversations={[conversations[1]]}
        onTogglePin={onTogglePin}
        loading={false}
        onOpenDrawer={() => {}}
        onRefresh={() => {}}
        onOpenSettings={() => {}}
        onStartChat={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /select project folder/i }));
    const dialog = screen.getByRole('dialog', { name: /project folder/i });
    const section = (name: string) => within(within(dialog).getByRole('group', { name }));
    expect(section('Pinned').getByRole('button', { name: 'app3' })).toBeInTheDocument();
    expect(section('Recent').getByRole('button', { name: 'app2' })).toBeInTheDocument();
    expect(section('All projects').getByRole('button', { name: 'app1' })).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Pin project app1' }));
    expect(await within(dialog).findByText('offline')).toBeInTheDocument();
    expect(onTogglePin).toHaveBeenCalledWith('/home/francesco/Progetti/app1', true);

    fireEvent.click(within(dialog).getByRole('button', { name: 'Unpin project app3' }));
    expect(onTogglePin).toHaveBeenLastCalledWith('/home/francesco/Progetti/app3', false);
    // Pinning neither selects the project nor closes the picker.
    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: 'Unpin project app3' })).toBeEnabled(),
    );
    expect(screen.getByRole('dialog', { name: /project folder/i })).toBeInTheDocument();
  });

  it('filters chats in ChatsDrawer, opens a conversation, and offers a New Chat button next to search', () => {
    const onOpenConversation = vi.fn();
    const onNewChat = vi.fn();
    const onClose = vi.fn();

    render(
      <ChatsDrawer
        open={true}
        conversations={conversations}
        loading={false}
        onClose={onClose}
        onNewChat={onNewChat}
        onOpenConversation={onOpenConversation}
        onRefresh={() => {}}
        onOpenSettings={() => {}}
      />,
    );

    const drawer = screen.getByRole('dialog', { name: /^chats$/i });
    expect(within(drawer).getByText('Refactor auth middleware')).toBeInTheDocument();
    expect(within(drawer).getByText('Add unit tests')).toBeInTheDocument();

    // No agent filter chips anymore
    expect(within(drawer).queryByRole('button', { name: /^claude$/i })).not.toBeInTheDocument();

    // Filter by text search
    fireEvent.change(within(drawer).getByPlaceholderText(/search chats or projects/i), {
      target: { value: 'unit tests' },
    });
    expect(within(drawer).queryByText('Refactor auth middleware')).not.toBeInTheDocument();
    expect(within(drawer).getByText('Add unit tests')).toBeInTheDocument();

    // Open conversation
    fireEvent.click(within(drawer).getByText('Add unit tests'));
    expect(onOpenConversation).toHaveBeenCalledWith(conversations[1]);
    expect(onClose).toHaveBeenCalled();

    // New Chat (+) sits next to the search field and closes the drawer
    const search = within(drawer).getByPlaceholderText(/search chats or projects/i);
    const newChat = within(drawer).getByRole('button', { name: /^new chat$/i });
    expect(search.parentElement!.parentElement).toContainElement(newChat);
    onClose.mockClear();
    fireEvent.click(newChat);
    expect(onNewChat).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
