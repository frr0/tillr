import { describe, it, expect, vi } from 'vitest';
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
    // + New chat button lives inside the composer card, not in the top header
    const header = screen.getByRole('button', { name: /open chats/i }).closest('header')!;
    const newChatBtn = screen.getByRole('button', { name: /^new chat$/i });
    expect(header).not.toContainElement(newChatBtn);
    expect(card).toContainElement(newChatBtn);
  });

  it('triggers onNewChat when clicking + inside the composer', () => {
    const onNewChat = vi.fn();
    render(
      <NewChatPage
        projects={[{ name: 'app1', path: '/home/u/app1' }]}
        loading={false}
        onOpenDrawer={() => {}}
        onNewChat={onNewChat}
        onRefresh={() => {}}
        onOpenSettings={() => {}}
        onStartChat={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /^new chat$/i }));
    expect(onNewChat).toHaveBeenCalledTimes(1);
  });

  it('hides quota percentages from the header and shows them inside the 3-dot menu', () => {
    render(
      <NewChatPage
        projects={[{ name: 'app1', path: '/home/u/app1' }]}
        quota={{
          agy: { fiveHourRemaining: 49, weeklyRemaining: 69, updatedAt: '2026-12-14T10:00:00Z' },
          claude: { fiveHourRemaining: 91, weeklyRemaining: 18, updatedAt: '2026-12-14T10:00:00Z' },
        }}
        loading={false}
        onOpenDrawer={() => {}}
        onRefresh={() => {}}
        onOpenSettings={() => {}}
        onStartChat={() => {}}
      />,
    );

    const header = screen.getByRole('button', { name: /open chats/i }).closest('header')!;
    expect(within(header).queryByText(/%/)).not.toBeInTheDocument();
    expect(within(header).queryByRole('button', { name: /quota/i })).not.toBeInTheDocument();

    fireEvent.click(within(header).getByRole('button', { name: 'More options' }));
    const menu = screen.getByRole('dialog', { name: 'Usage' });
    expect(within(menu).getByText(/5h 49% · 7d 69%/)).toBeInTheDocument();
    expect(within(menu).getByText(/5h 91% · 7d 18%/)).toBeInTheDocument();

    fireEvent.click(within(menu).getByRole('button', { name: /antigravity/i }));
    const details = screen.getByRole('dialog', { name: 'Usage' });
    expect(within(details).getByText('49%')).toBeInTheDocument();
    expect(within(details).getByText('69%')).toBeInTheDocument();
  });

  it('shows a fallback message in the 3-dot menu when no quota data is available', () => {
    render(
      <NewChatPage
        projects={[{ name: 'app1', path: '/home/u/app1' }]}
        quota={null}
        loading={false}
        onOpenDrawer={() => {}}
        onRefresh={() => {}}
        onOpenSettings={() => {}}
        onStartChat={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'More options' }));
    const menu = screen.getByRole('dialog', { name: 'Usage' });
    expect(within(menu).getByText('No usage data available.')).toBeInTheDocument();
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
  it('renders the attach button in the bottom toolbar row and includes footer content when provided', () => {
    const { container, rerender } = render(
      <Composer running={false} onSend={() => {}} onStop={() => {}} />,
    );
    const inputRow = screen.getByPlaceholderText('Message agent...').parentElement!;
    const card = inputRow.parentElement!;
    expect(card.className).toContain('rounded-[29px]');
    expect(card.className).toContain('p-2');
    expect(card.children).toHaveLength(2);
    const attachBtn = screen.getByRole('button', { name: 'Attach image' });
    expect(inputRow).not.toContainElement(attachBtn);
    expect(card.children[1]).toContainElement(attachBtn);
    expect(container.querySelector('[data-testid="f"]')).toBeNull();

    rerender(
      <Composer running={false} onSend={() => {}} onStop={() => {}} footer={<i data-testid="f" />} />,
    );
    const outer = screen.getByPlaceholderText('Message agent...').parentElement!.parentElement!;
    expect(outer).toContainElement(screen.getByTestId('f'));
    expect(outer.children[1]).toContainElement(screen.getByRole('button', { name: 'Attach image' }));

    rerender(
      <Composer
        running={false}
        onSend={() => {}}
        onStop={() => {}}
        footer={(attach) => (
          <div data-testid="rp-footer">
            <span data-testid="slot">{attach}</span>
          </div>
        )}
      />,
    );
    const rpInputRow = screen.getByPlaceholderText('Message agent...').parentElement!;
    const rpCard = rpInputRow.parentElement!;
    const rpAttach = screen.getByRole('button', { name: 'Attach image' });
    expect(rpInputRow).not.toContainElement(rpAttach);
    expect(rpCard.children[1]).toContainElement(rpAttach);
    expect(screen.getByTestId('slot')).toContainElement(rpAttach);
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
    expect(rowA.firstElementChild?.className).toContain('text-[#e8967a]');
    expect(rowA.title).toContain('zeta');
    expect(screen.getByRole('img', { name: 'Running' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Title c/ })).toHaveTextContent('C');
    const rowB = screen.getByRole('button', { name: /Title b/ });
    expect(rowB).toHaveTextContent('?');
    expect(screen.getByRole('img', { name: 'Unread response' })).toBeInTheDocument();
  });
});
