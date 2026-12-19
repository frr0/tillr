import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import type { ChatMessage } from '@shellgui/shared';
import { MessageBubble, safeUrlTransform } from '../src/components/MessageBubble';

function assistantMessage(text: string): ChatMessage {
  return {
    id: 'msg-1',
    role: 'assistant',
    text,
    createdAt: '2026-01-01T00:00:00.000Z',
  };
}

describe('MessageBubble clickable Obsidian & markdown links', () => {
  it('renders obsidian://, file://...md, and https:// links with preserved href and calls onOpenLink', () => {
    const onOpenLink = vi.fn();
    const md = [
      '[Vault Note](obsidian://open?vault=MyVault&file=Notes%2FPlan.md)',
      '[Local Doc](file:///home/user/Progetti/demo/README.md#L10-L20)',
      '[Relative Doc](./docs/guide.markdown#section)',
      '[Web Site](https://example.com)',
    ].join(' | ');

    render(<MessageBubble message={assistantMessage(md)} onOpenLink={onOpenLink} />);

    const obsidianLink = screen.getByRole('link', { name: 'Vault Note' });
    expect(obsidianLink).toHaveAttribute(
      'href',
      'obsidian://open?vault=MyVault&file=Notes%2FPlan.md',
    );
    fireEvent.click(obsidianLink);
    expect(onOpenLink).toHaveBeenCalledWith(
      'obsidian://open?vault=MyVault&file=Notes%2FPlan.md',
    );

    const fileLink = screen.getByRole('link', { name: 'Local Doc' });
    expect(fileLink).toHaveAttribute(
      'href',
      'file:///home/user/Progetti/demo/README.md#L10-L20',
    );
    fireEvent.click(fileLink);
    expect(onOpenLink).toHaveBeenCalledWith(
      'file:///home/user/Progetti/demo/README.md#L10-L20',
    );

    const relLink = screen.getByRole('link', { name: 'Relative Doc' });
    expect(relLink).toHaveAttribute('href', './docs/guide.markdown#section');
    fireEvent.click(relLink);
    expect(onOpenLink).toHaveBeenCalledWith('./docs/guide.markdown#section');

    const webLink = screen.getByRole('link', { name: 'Web Site' });
    expect(webLink).toHaveAttribute('href', 'https://example.com');
    expect(webLink).toHaveAttribute('target', '_blank');
    expect(webLink).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('sanitizes javascript: and other unsafe URL schemes', () => {
    expect(safeUrlTransform('javascript:alert(1)')).toBe('');
    expect(safeUrlTransform('java\tscript:alert(1)')).toBe('');
    expect(safeUrlTransform('data:text/html,<script>alert(1)</script>')).toBe('');
    expect(safeUrlTransform('obsidian://open?vault=V&file=a.md')).toBe(
      'obsidian://open?vault=V&file=a.md',
    );
    expect(safeUrlTransform('file:///tmp/a.md')).toBe('file:///tmp/a.md');

    const onOpenLink = vi.fn();
    render(
      <MessageBubble
        message={assistantMessage('[Bad](javascript:alert(1))')}
        onOpenLink={onOpenLink}
      />,
    );

    expect(screen.queryByRole('link', { name: 'Bad' })).not.toBeInTheDocument();
    expect(onOpenLink).not.toHaveBeenCalled();
  });
});
