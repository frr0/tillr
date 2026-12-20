import { describe, it, expect } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import type { ConversationSummary } from '@shellgui/shared';
import { NewChatPage } from '../src/screens/NewChatPage';
import { Composer } from '../src/components/Composer';
import { ChatsDrawer } from '../src/components/ChatsDrawer';

describe('NewChatPage layout', () => {
  it('shows only the brand mark in the centre and puts controls inside the composer card', () => {
    render(
      <NewChatPage
        projects={[{ name: 'app1', path: '/home/u/app1' }]}
        loading={false}
        onListModels={async () => ({ agent: 'agy', models: [] }) as never}
        onOpenDrawer={() => {}}
        onRefresh={() => {}}
        onOpenSettings={() => {}}
        onStartChat={() => {}}
      />,
    );
    expect(screen.getByRole('heading', { level: 1, name: 'Helm' })).toBeInTheDocument();
    expect(screen.queryByText(/choose a project folder/i)).not.toBeInTheDocument();

    const textarea = screen.getByPlaceholderText('Message agent...');
    const card = textarea.parentElement!.parentElement!;
    for (const name of [/select project folder/i, /^subscription:/i, /launch options/i, /^commands$/i, /^model:/i]) {
      expect(card).toContainElement(screen.getByRole('button', { name }));
    }
    const footerRow = screen.getByRole('button', { name: /select project folder/i }).parentElement!;
    expect(footerRow.className).toContain('flex-nowrap');
    expect(screen.getByRole('main')).not.toContainElement(
      screen.getByRole('button', { name: /launch options/i }),
    );
    // Top header has + New chat button next to the H logo
    const header = screen.getByRole('button', { name: /open chats/i }).closest('header')!;
    expect(header).toContainElement(screen.getByRole('button', { name: /^new chat$/i }));
  });

  it('opens the subscription picker BottomSheet and switches provider', () => {
    render(
      <NewChatPage
        projects={[{ name: 'app1', path: '/home/u/app1' }]}
        loading={false}
        onListModels={async () => ({ agent: 'agy', models: [] }) as never}
        onOpenDrawer={() => {}}
        onRefresh={() => {}}
        onOpenSettings={() => {}}
        onStartChat={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /^subscription: antigravity$/i }));
    const dialog = screen.getByRole('dialog', { name: /select subscription/i });
    fireEvent.click(within(dialog).getByRole('button', { name: /claude code/i }));
    expect(screen.getByRole('button', { name: /^subscription: claude code$/i })).toBeInTheDocument();
  });
});

describe('Composer footer', () => {
  it('renders the footer inside the card only when provided', () => {
    const { container, rerender } = render(
      <Composer running={false} onSend={() => {}} onStop={() => {}} />,
    );
    const card = screen.getByPlaceholderText('Message agent...').parentElement!.parentElement!;
    expect(card.className).toContain('rounded-[29px]');
    expect(card.className).toContain('p-2');
    expect(card.children).toHaveLength(1);
    expect(container.querySelector('[data-testid="f"]')).toBeNull();

    rerender(
      <Composer running={false} onSend={() => {}} onStop={() => {}} footer={<i data-testid="f" />} />,
    );
    const outer = screen.getByPlaceholderText('Message agent...').parentElement!.parentElement!;
    expect(outer).toContainElement(screen.getByTestId('f'));
  });
});

describe('ChatsDrawer compact rows', () => {
  it('shows the project letter badge with running and unread indicators', () => {
    const conv = (id: string, running: boolean, cwd: string): ConversationSummary =>
      ({
        id,
        agent: 'claude',
        cwd,
        title: `Title ${id}`,
        updatedAt: new Date().toISOString(),
        running,
      }) as ConversationSummary;
    render(
      <ChatsDrawer
        open
        conversations={[conv('a', true, '/home/u/zeta'), conv('b', false, ''), conv('c', false, '/home/u/.config')]}
        unreadConversationIds={new Set(['b'])}
        loading={false}
        onClose={() => {}}
        onNewChat={() => {}}
        onOpenConversation={() => {}}
        onRefresh={() => {}}
        onOpenSettings={() => {}}
      />,
    );
    const rowA = screen.getByRole('button', { name: /Title a/ });
    expect(rowA).toHaveTextContent('Z');
    expect(rowA.title).toContain('zeta');
    expect(screen.getByRole('img', { name: 'Running' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Title c/ })).toHaveTextContent('C');
    const rowB = screen.getByRole('button', { name: /Title b/ });
    expect(rowB).toHaveTextContent('?');
    expect(screen.getByRole('img', { name: 'Unread response' })).toBeInTheDocument();
  });
});
