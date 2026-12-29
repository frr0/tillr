import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { ChatsDrawer } from '../src/components/ChatsDrawer';
import { ChatScreen } from '../src/screens/ChatScreen';
import { groupProjects } from '../src/projectSections';
import { isWorktree, projectNameOf } from '../src/projectName';

const cwd = '/home/u/.config/tillr/worktrees/1234-uuid';
const projectCwd = '/home/u/projects/app1';

const client = {
  listCheckpoints: vi.fn().mockResolvedValue({ checkpoints: [] }),
  connectStream: vi.fn(() => ({ close: vi.fn() })),
} as never;

function chat(main?: string) {
  render(
    <ChatScreen
      client={client}
      sessionId="s1"
      agent="claude"
      cwd={cwd}
      projectCwd={main}
      projectName={projectNameOf({ cwd, projectCwd: main })}
      worktreeBranch="helm/1234"
      title="T"
      initialMessages={[]}
      onBack={() => {}}
    />,
  );
}

describe('worktree project labels', () => {
  it('names a worktree session after its project and falls back to cwd', () => {
    expect(projectNameOf({ cwd, projectCwd })).toBe('app1');
    expect(projectNameOf({ cwd })).toBe('1234-uuid');
    expect(isWorktree({ cwd, projectCwd })).toBe(true);
    expect(isWorktree({ cwd: `${projectCwd}/`, projectCwd })).toBe(false);
    expect(isWorktree({ cwd })).toBe(false);
  });

  it('shows the badge and both paths in a worktree chat', () => {
    chat(projectCwd);
    expect(screen.getAllByText('worktree').length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('button', { name: 'More options' }));
    expect(screen.getByText(projectCwd)).toBeTruthy();
    expect(screen.getByText(cwd)).toBeTruthy();
  });

  it('adds nothing without projectCwd', () => {
    chat();
    fireEvent.click(screen.getByRole('button', { name: 'More options' }));
    expect(screen.queryByText('worktree')).toBeNull();
    expect(screen.queryByText(cwd)).toBeNull();
  });

  it('labels and searches list rows by project', () => {
    render(
      <ChatsDrawer
        {...({
          open: true,
          loading: false,
          conversations: [
            { id: 'a', agent: 'claude', title: 'Fix bug', cwd, projectCwd, updatedAt: new Date().toISOString(), running: false },
          ],
          onClose: () => {},
          onNewChat: () => {},
          onOpenConversation: () => {},
          onRefresh: () => {},
          onOpenSettings: () => {},
        } as React.ComponentProps<typeof ChatsDrawer>)}
      />,
    );
    expect(screen.getByText('worktree')).toBeTruthy();
    expect(screen.getByText(/app1/)).toBeTruthy();
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'app1' } });
    expect(screen.getByText('Fix bug')).toBeTruthy();
  });

  it('groups a worktree conversation under its project', () => {
    const projects = [{ name: 'app1', path: projectCwd }];
    expect(groupProjects(projects, [{ cwd, projectCwd, updatedAt: '2026-01-01' }]).recent).toEqual(projects);
  });
});
