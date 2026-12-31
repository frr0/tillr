import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import type { ConversationSummary } from '@tillr/shared';
import { NewChatPage } from '../src/screens/NewChatPage';
import { Composer } from '../src/components/Composer';
import { filterSlashCommands } from '../src/slashCommands';
import { runSlash } from './slashHelpers';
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
    expect(screen.getByRole('heading', { level: 1, name: 'tillr' })).toBeInTheDocument();
    expect(screen.queryByText(/choose a project folder/i)).not.toBeInTheDocument();

    const textarea = screen.getByPlaceholderText('Message agent...');
    const card = textarea.parentElement!.parentElement!;
    for (const name of [/select project folder/i, /^subscription:/i, /^model:/i, /^attach image$/i]) {
      expect(card).toContainElement(screen.getByRole('button', { name }));
    }
    const footerRow = screen.getByRole('button', { name: /select project folder/i }).parentElement!;
    expect(footerRow.className).toContain('flex-nowrap');
    expect(card).toContainElement(screen.getByRole('button', { name: 'Options' }));
    // Commands and the separate attach chip are gone from the footer
    expect(screen.queryByRole('button', { name: /^commands$/i })).not.toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /^attach image$/i })).toHaveLength(1);
    // The + inside the input row attaches images; it no longer starts a new chat
    expect(textarea.parentElement).toContainElement(screen.getByRole('button', { name: /^attach image$/i }));
    expect(screen.queryByRole('button', { name: /^new chat$/i })).not.toBeInTheDocument();
  });

  it('opens the Options sheet from the footer button, also without effort levels', async () => {
    render(
      <NewChatPage
        projects={[{ name: 'app1', path: '/home/u/app1' }]}
        loading={false}
        onListModels={async () =>
          ({ agent: 'agy', models: [{ value: 'flat', label: 'Flat', group: 'Gemini', efforts: [] }] }) as never
        }
        onOpenDrawer={() => {}}
        onRefresh={() => {}}
        onOpenSettings={() => {}}
        onStartChat={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /^model:/i }));
    fireEvent.click(await screen.findByRole('button', { name: /flat/i }));
    expect(screen.queryByRole('button', { name: /^effort:/i })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Options' }));
    expect(await screen.findByRole('dialog', { name: 'Launch options' })).toBeInTheDocument();
  });

  it('clicking + opens the image picker and does not call onNewChat', () => {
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
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    expect(input.accept).toBe('image/*');
    const click = vi.spyOn(input, 'click');
    fireEvent.click(screen.getByRole('button', { name: /^attach image$/i }));
    expect(click).toHaveBeenCalledTimes(1);
    expect(onNewChat).not.toHaveBeenCalled();
  });

  it('runs /new from the slash menu and resets the composer', () => {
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
    runSlash('new');
    expect(onNewChat).toHaveBeenCalledTimes(1);
    expect((screen.getByPlaceholderText('Message agent...') as HTMLTextAreaElement).value).toBe('');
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
  it('puts + attach in the input row and renders footer content below it', () => {
    const { rerender } = render(<Composer running={false} onSend={() => {}} onStop={() => {}} />);
    const inputRow = screen.getByPlaceholderText('Message agent...').parentElement!;
    const card = inputRow.parentElement!;
    expect(card.className).toContain('rounded-card');
    expect(card.className).toContain('p-2');
    expect(card.children).toHaveLength(1);
    expect(inputRow).toContainElement(screen.getByRole('button', { name: 'Attach image' }));

    rerender(
      <Composer running={false} onSend={() => {}} onStop={() => {}} footer={<i data-testid="f" />} />,
    );
    const outer = screen.getByPlaceholderText('Message agent...').parentElement!.parentElement!;
    expect(outer).toContainElement(screen.getByTestId('f'));
    expect(outer.children[1]).toContainElement(screen.getByTestId('f'));
  });
});

describe('Composer slash commands', () => {
  const entries = (q: string) =>
    filterSlashCommands('claude', q, ['model', 'new', 'options']);

  function setup() {
    const onSlashSelect = vi.fn();
    const onSend = vi.fn();
    render(
      <Composer
        running={false}
        onSend={onSend}
        onStop={() => {}}
        getSlashEntries={entries}
        onSlashSelect={onSlashSelect}
      />,
    );
    return { onSlashSelect, onSend, input: screen.getByPlaceholderText('Message agent...') as HTMLTextAreaElement };
  }

  it('shows a filtered popup for a bare slash token and hides it once whitespace is typed', () => {
    const { input } = setup();
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    fireEvent.change(input, { target: { value: '/mo' } });
    const list = screen.getByRole('listbox', { name: 'Slash commands' });
    expect(within(list).getByText('/model')).toBeInTheDocument();
    expect(within(list).queryByText('/new')).not.toBeInTheDocument();
    fireEvent.change(input, { target: { value: '/model gpt' } });
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
  });

  it('navigates with arrows, runs on Enter, completes on Tab and dismisses on Escape', () => {
    const { input, onSlashSelect, onSend } = setup();
    fireEvent.change(input, { target: { value: '/' } });
    const options = () => screen.getAllByRole('option');
    expect(options()[0]).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(options()[1]).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(options()[options().length - 1]).toHaveAttribute('aria-selected', 'true');

    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    expect(input.value).toBe('/');

    fireEvent.change(input, { target: { value: '/n' } });
    fireEvent.keyDown(input, { key: 'Tab' });
    expect(input.value).toBe('/new');
    expect(onSlashSelect).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSlashSelect).toHaveBeenCalledWith(expect.objectContaining({ kind: 'helm', action: 'new' }));
    expect(input.value).toBe('');
    expect(onSend).not.toHaveBeenCalled();
  });

  it('runs a tapped entry and inserts agent commands that take arguments', () => {
    const { input, onSlashSelect } = setup();
    fireEvent.change(input, { target: { value: '/opt' } });
    fireEvent.click(screen.getByRole('option', { name: /\/options/ }));
    expect(onSlashSelect).toHaveBeenCalledWith(expect.objectContaining({ action: 'options' }));

    fireEvent.change(input, { target: { value: '/pla' } });
    fireEvent.click(screen.getByRole('option', { name: /\/plan/ }));
    expect(input.value).toBe('/plan ');
    expect(onSlashSelect).toHaveBeenCalledTimes(1);
  });
});

describe('ChatsDrawer compact rows', () => {
  it('shows the agent icon with running and unread indicators', () => {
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
    const iconA = rowA.querySelector('[data-testid="chat-row-agent-icon"]');
    expect(iconA).toHaveAttribute('data-agent', 'claude');
    expect(iconA?.className).toContain('text-agent-claude');
    expect(iconA?.querySelector('svg')).not.toBeNull();
    expect(rowA).not.toHaveTextContent('Z');
    expect(rowA.title).toContain('zeta');
    expect(screen.getByRole('img', { name: 'Running' })).toBeInTheDocument();
    const rowB = screen.getByRole('button', { name: /Title b/ });
    expect(rowB.querySelector('[data-testid="chat-row-agent-icon"] svg')).not.toBeNull();
    expect(screen.getByRole('img', { name: 'Unread response' })).toBeInTheDocument();
  });
});

describe('Composer slash edge cases', () => {
  const entries = (q: string) => filterSlashCommands('claude', q, ['model', 'new', 'options']);

  it('Enter only runs a prefix match or an explicit selection; otherwise it is a normal key', () => {
    const onSlashSelect = vi.fn();
    render(
      <Composer running={false} onSend={() => {}} onStop={() => {}} getSlashEntries={entries} onSlashSelect={onSlashSelect} />,
    );
    const input = screen.getByPlaceholderText('Message agent...') as HTMLTextAreaElement;
    // "ew" only fuzzy/substring matches /new: Enter must not run it.
    fireEvent.change(input, { target: { value: '/ew' } });
    expect(screen.getByRole('listbox')).toBeInTheDocument();
    const notPrevented = fireEvent.keyDown(input, { key: 'Enter' });
    expect(notPrevented).toBe(true);
    expect(onSlashSelect).not.toHaveBeenCalled();
    // After moving the selection with the arrows it runs.
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSlashSelect).toHaveBeenCalledTimes(1);
  });

  it('ignores Enter while an IME composition is active', () => {
    const onSlashSelect = vi.fn();
    render(
      <Composer running={false} onSend={() => {}} onStop={() => {}} getSlashEntries={entries} onSlashSelect={onSlashSelect} />,
    );
    const input = screen.getByPlaceholderText('Message agent...');
    fireEvent.change(input, { target: { value: '/new' } });
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    expect(onSlashSelect).not.toHaveBeenCalled();
  });

  it('Tab completes agent insert entries with their command text', () => {
    render(
      <Composer
        running={false}
        onSend={() => {}}
        onStop={() => {}}
        getSlashEntries={(q) => filterSlashCommands('claude', q, [])}
        onSlashSelect={() => {}}
      />,
    );
    const input = screen.getByPlaceholderText('Message agent...') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '/subag' } });
    fireEvent.keyDown(input, { key: 'Tab' });
    expect(input.value).toBe('Use a subagent to ');
  });

  it('keeps the draft when the action is ignored by canRunSlash', () => {
    const onSlashSelect = vi.fn();
    render(
      <Composer
        running={false}
        onSend={() => {}}
        onStop={() => {}}
        getSlashEntries={entries}
        onSlashSelect={onSlashSelect}
        canRunSlash={() => false}
      />,
    );
    const input = screen.getByPlaceholderText('Message agent...') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: '/options' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onSlashSelect).not.toHaveBeenCalled();
    expect(input.value).toBe('/options');
  });
});

describe('NewChatPage options entry points', () => {
  const props = {
    projects: [{ name: 'app1', path: '/home/u/app1' }],
    loading: false,
    onOpenDrawer: () => {},
    onRefresh: () => {},
    onOpenSettings: () => {},
    onStartChat: () => {},
  };

  it('opens Launch options from the more menu', () => {
    render(<NewChatPage {...props} />);
    fireEvent.click(screen.getByRole('button', { name: 'More options' }));
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Usage' })).getByRole('button', { name: 'Options' }));
    expect(screen.getByRole('dialog', { name: 'Launch options' })).toBeInTheDocument();
  });

  it('only offers /model when models can be listed and /quota when quota exists', () => {
    const { unmount } = render(<NewChatPage {...props} />);
    const input = screen.getByPlaceholderText('Message agent...');
    fireEvent.change(input, { target: { value: '/' } });
    const list = screen.getByRole('listbox');
    expect(within(list).queryByText('/model')).not.toBeInTheDocument();
    expect(within(list).queryByText('/quota')).not.toBeInTheDocument();
    unmount();
    render(<NewChatPage {...props} onListModels={async () => ({ agent: 'agy', models: [] }) as never} />);
    fireEvent.change(screen.getByPlaceholderText('Message agent...'), { target: { value: '/' } });
    expect(within(screen.getByRole('listbox')).getByText('/model')).toBeInTheDocument();
  });
});
