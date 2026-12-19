import { useState } from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { BottomSheet } from '../src/components/BottomSheet';

describe('BottomSheet', () => {
  it('renders nothing when closed', () => {
    const { container } = render(
      <BottomSheet open={false} onClose={() => {}} title="Hidden">
        <p>Body</p>
      </BottomSheet>,
    );
    expect(container.firstChild).toBeNull();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it('exposes dialog accessibility attributes and optional slots', () => {
    const onClose = vi.fn();
    render(
      <BottomSheet
        open={true}
        onClose={onClose}
        title="Sheet Title"
        subtitle="Helpful subtitle"
        headerRight={<button type="button">Action</button>}
        footer={<button type="button">Save</button>}
      >
        <p>Sheet content</p>
      </BottomSheet>,
    );

    const dialog = screen.getByRole('dialog', { name: 'Sheet Title' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(screen.getByText('Helpful subtitle')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Action' })).toBeInTheDocument();
    expect(screen.getByText('Sheet content')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes on backdrop click but not when clicking inside the panel', () => {
    const onClose = vi.fn();
    render(
      <BottomSheet open={true} onClose={onClose} title="Dismissible">
        <button type="button">Inner button</button>
      </BottomSheet>,
    );

    fireEvent.click(screen.getByRole('dialog', { name: 'Dismissible' }));
    fireEvent.click(screen.getByRole('button', { name: 'Inner button' }));
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('bottom-sheet-backdrop'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('closes on Escape key while open and cleans up listener when closed', () => {
    const onClose = vi.fn();
    const { rerender, unmount } = render(
      <BottomSheet open={true} onClose={onClose} title="Escape test">
        <p>Body</p>
      </BottomSheet>,
    );

    fireEvent.keyDown(window, { key: 'Enter' });
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);

    rerender(
      <BottomSheet open={false} onClose={onClose} title="Escape test">
        <p>Body</p>
      </BottomSheet>,
    );
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);

    unmount();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('moves focus to the dialog panel on open and restores focus on close', () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <div>
          <button type="button" onClick={() => setOpen(true)}>
            Open sheet
          </button>
          <BottomSheet open={open} onClose={() => setOpen(false)} title="Focus test">
            <p>Body</p>
          </BottomSheet>
        </div>
      );
    }

    render(<Harness />);
    const trigger = screen.getByRole('button', { name: 'Open sheet' });
    trigger.focus();
    expect(trigger).toHaveFocus();

    fireEvent.click(trigger);
    expect(screen.getByRole('dialog', { name: 'Focus test' })).toHaveFocus();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });
});
