import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { NewChatPage } from '../src/screens/NewChatPage';

const projects = [
  { name: 'app1', path: '/home/francesco/Progetti/app1' },
];

describe('NewChatPage bottom sheets', () => {
  it('opens Launch options as a dialog and dismisses on backdrop click and Escape', () => {
    render(
      <NewChatPage
        projects={projects}
        loading={false}
        onOpenDrawer={() => {}}
        onRefresh={() => {}}
        onOpenSettings={() => {}}
        onStartChat={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /launch options/i }));
    const dialog = screen.getByRole('dialog', { name: 'Launch options' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');

    // Inside click keeps it open
    fireEvent.click(dialog);
    expect(screen.getByRole('dialog', { name: 'Launch options' })).toBeInTheDocument();

    // Backdrop click closes it
    fireEvent.click(screen.getByTestId('bottom-sheet-backdrop'));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // Escape closes it
    fireEvent.click(screen.getByRole('button', { name: /launch options/i }));
    expect(screen.getByRole('dialog', { name: 'Launch options' })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('transitions cleanly from Launch options to Configure and back', async () => {
    const onGetExtensions = vi.fn().mockResolvedValue({
      agent: 'agy',
      mcps: [{ id: 'github', name: 'GitHub', enabled: true }],
      plugins: [],
    });

    render(
      <NewChatPage
        projects={projects}
        loading={false}
        onOpenDrawer={() => {}}
        onRefresh={() => {}}
        onOpenSettings={() => {}}
        onStartChat={() => {}}
        onGetExtensions={onGetExtensions}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /launch options/i }));
    const optionsDialog = screen.getByRole('dialog', { name: 'Launch options' });

    fireEvent.click(within(optionsDialog).getByRole('button', { name: 'Configure...' }));

    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    const configureDialog = screen.getByRole('dialog', { name: 'Configure (agy)' });
    expect(onGetExtensions).toHaveBeenCalledWith('agy');
    expect(await within(configureDialog).findByText('GitHub')).toBeInTheDocument();

    // Back returns to Launch options
    fireEvent.click(within(configureDialog).getByRole('button', { name: 'Back' }));
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(screen.getByRole('dialog', { name: 'Launch options' })).toBeInTheDocument();

    // Done closes Configure
    fireEvent.click(screen.getByRole('button', { name: 'Configure...' }));
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('renders Model, Options, and Commands buttons, filters commands by agent, and inserts/sends commands', () => {
    const onStartChat = vi.fn();
    const onListModels = vi.fn().mockResolvedValue({
      agent: 'agy',
      models: [{ value: 'helium', label: 'Helium', group: 'Gemini' }],
    });

    render(
      <NewChatPage
        projects={projects}
        loading={false}
        onOpenDrawer={() => {}}
        onRefresh={() => {}}
        onOpenSettings={() => {}}
        onStartChat={onStartChat}
        onListModels={onListModels}
      />,
    );

    expect(screen.getByRole('button', { name: /model: auto model/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /launch options/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Commands' })).toBeInTheDocument();

    // Default agent is agy -> shows agy commands, not claude-only /cost
    fireEvent.click(screen.getByRole('button', { name: 'Commands' }));
    const agyDialog = screen.getByRole('dialog', { name: 'Quick commands' });
    expect(within(agyDialog).getByText('/boost')).toBeInTheDocument();
    expect(within(agyDialog).queryByText('/cost')).not.toBeInTheDocument();

    // Insert command populates composer draft without starting a chat
    fireEvent.click(within(agyDialog).getByRole('button', { name: /\/btw/i }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    const input = screen.getByPlaceholderText(/message agent/i) as HTMLTextAreaElement;
    expect(input.value).toBe('/btw ');
    expect(onStartChat).not.toHaveBeenCalled();

    // Switch to claude -> shows claude commands and sends immediately on send-mode command
    fireEvent.click(screen.getByRole('button', { name: /^claude$/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Commands' }));
    const claudeDialog = screen.getByRole('dialog', { name: 'Quick commands' });
    expect(within(claudeDialog).getByText('/cost')).toBeInTheDocument();
    expect(within(claudeDialog).queryByText('/boost')).not.toBeInTheDocument();

    fireEvent.click(within(claudeDialog).getByRole('button', { name: /\/usage/i }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(onStartChat).toHaveBeenCalledWith(
      {
        agent: 'claude',
        cwd: '/home/francesco/Progetti/app1',
        permissionMode: 'auto',
      },
      '/usage',
      undefined,
    );
  });
});
