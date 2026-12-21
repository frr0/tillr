import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { NewChatPage } from '../src/screens/NewChatPage';
import { NewChatSheet } from '../src/components/NewChatSheet';

const projects = [{ name: 'app1', path: '/home/francesco/Progetti/app1' }];

function page(onStartChat: ReturnType<typeof vi.fn>) {
  return render(<NewChatPage
    projects={projects}
    loading={false}
    onOpenDrawer={() => {}}
    onRefresh={() => {}}
    onOpenSettings={() => {}}
    onStartChat={onStartChat}
  />);
}

describe('isolated worktree option', () => {
  it('adds worktree only when enabled in NewChatPage request', () => {
    const onStartChat = vi.fn();
    page(onStartChat);
    fireEvent.click(screen.getByRole('button', { name: /launch options/i }));
    fireEvent.click(screen.getByRole('switch', { name: 'Isolated worktree' }));
    fireEvent.change(screen.getByPlaceholderText('Message agent...'), { target: { value: 'hello' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(onStartChat.mock.calls[0][0]).toMatchObject({ worktree: true });
  });

  it('omits worktree from the default NewChatSheet request', () => {
    const onCreate = vi.fn();
    render(<NewChatSheet projects={projects} onClose={() => {}} onCreate={onCreate} />);
    fireEvent.click(screen.getByRole('button', { name: 'Start Chat' }));
    expect(onCreate.mock.calls[0][0]).not.toHaveProperty('worktree');
  });

  it('adds worktree only when enabled in NewChatSheet request', () => {
    const onCreate = vi.fn();
    render(<NewChatSheet projects={projects} onClose={() => {}} onCreate={onCreate} />);
    fireEvent.click(screen.getByRole('switch', { name: 'Isolated worktree' }));
    fireEvent.click(screen.getByRole('button', { name: 'Start Chat' }));
    expect(onCreate.mock.calls[0][0]).toMatchObject({ worktree: true });
  });
});
