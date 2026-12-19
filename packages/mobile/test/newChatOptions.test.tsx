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
});
