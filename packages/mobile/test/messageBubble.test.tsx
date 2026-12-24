import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import type { ChatMessage } from '@tillr/shared';
import {
  MessageBubble,
  isLocalMarkdownLink,
  safeUrlTransform,
} from '../src/components/MessageBubble';
import { resolveLocalMarkdownHref } from '../src/screens/ChatScreen';

function assistantMessage(text: string): ChatMessage {
  return {
    id: 'msg-1',
    role: 'assistant',
    text,
    createdAt: '2026-01-01T00:00:00.000Z',
  };
}

describe('MessageBubble clickable Obsidian & markdown links', () => {
  it('classifies local markdown links correctly and excludes http(s), mailto, obsidian, and anchors', () => {
    expect(isLocalMarkdownLink('/abs/path/plan.md')).toBe(true);
    expect(isLocalMarkdownLink('/abs/path/plan.md#L10-L20')).toBe(true);
    expect(isLocalMarkdownLink('./docs/guide.markdown#section')).toBe(true);
    expect(isLocalMarkdownLink('file:///home/user/README.md')).toBe(true);
    expect(isLocalMarkdownLink('file:///home/user/file.txt')).toBe(false);
    expect(isLocalMarkdownLink('https://github.com/x/README.md')).toBe(false);
    expect(isLocalMarkdownLink('http://example.com/plan.markdown#top')).toBe(false);
    expect(isLocalMarkdownLink('mailto:user@example.com')).toBe(false);
    expect(isLocalMarkdownLink('obsidian://open?vault=V&file=a.md')).toBe(false);
    expect(isLocalMarkdownLink('#section.md')).toBe(false);
  });

  it('renders obsidian://, local .md/.markdown, and https:// links with proper behavior', () => {
    const onOpenLink = vi.fn();
    const md = [
      '[Vault Note](obsidian://open?vault=MyVault&file=Notes%2FPlan.md)',
      '[Local Doc](file:///home/user/Progetti/demo/README.md#L10-L20)',
      '[Abs Plan](/abs/path/plan.md)',
      '[Relative Doc](./docs/guide.markdown#section)',
      '[Web Site](https://example.com)',
      '[GitHub Readme](https://github.com/x/README.md)',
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

    const absLink = screen.getByRole('link', { name: 'Abs Plan' });
    expect(absLink).toHaveAttribute('href', '/abs/path/plan.md');
    fireEvent.click(absLink);
    expect(onOpenLink).toHaveBeenCalledWith('/abs/path/plan.md');

    const relLink = screen.getByRole('link', { name: 'Relative Doc' });
    expect(relLink).toHaveAttribute('href', './docs/guide.markdown#section');
    fireEvent.click(relLink);
    expect(onOpenLink).toHaveBeenCalledWith('./docs/guide.markdown#section');

    const webLink = screen.getByRole('link', { name: 'Web Site' });
    expect(webLink).toHaveAttribute('href', 'https://example.com');
    expect(webLink).toHaveAttribute('target', '_blank');
    expect(webLink).toHaveAttribute('rel', 'noopener noreferrer');

    onOpenLink.mockClear();
    const ghReadme = screen.getByRole('link', { name: 'GitHub Readme' });
    expect(ghReadme).toHaveAttribute('href', 'https://github.com/x/README.md');
    expect(ghReadme).toHaveAttribute('target', '_blank');
    expect(ghReadme).toHaveAttribute('rel', 'noopener noreferrer');
    fireEvent.click(ghReadme);
    expect(onOpenLink).not.toHaveBeenCalled();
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

  it('resolves and percent-decodes local markdown paths while keeping file:// URIs intact', () => {
    expect(
      resolveLocalMarkdownHref('docs/Perch%C3%A9.md#sec', '/home/u/Progetti/shellgui'),
    ).toBe('/home/u/Progetti/shellgui/docs/Perché.md#sec');
    expect(
      resolveLocalMarkdownHref('/home/u/Obsidian%20Vault/plan.md', '/home/u/Progetti/shellgui'),
    ).toBe('/home/u/Obsidian Vault/plan.md');
    expect(
      resolveLocalMarkdownHref('../shared/README.md', '/home/u/Progetti/shellgui'),
    ).toBe('/home/u/Progetti/shared/README.md');
    expect(
      resolveLocalMarkdownHref('file:///home/u/Obsidian%20Vault/plan.md#L1', '/home/u/Progetti'),
    ).toBe('file:///home/u/Obsidian%20Vault/plan.md#L1');
    expect(resolveLocalMarkdownHref('docs/guide.md')).toBeNull();
  });
});

describe('MessageBubble supervisor follow-ups', () => {
  const followUp = 'Verification failed (attempt 1/3):\n$ npm test (exit 1)\nboom\nFix the errors.';
  const base: ChatMessage = { id: 'u', role: 'user', text: followUp, createdAt: '2026-01-01T00:00:00.000Z' };

  it('renders a marked supervisor message as a collapsed muted card without rewind menu', () => {
    render(<MessageBubble message={{ ...base, source: 'supervisor' }} checkpoint={{ seq: 1, createdAt: 'x' }} onRewind={vi.fn()} />);
    expect(screen.getByText('🛡 Supervisor')).toBeInTheDocument();
    expect(screen.getByText('Verification failed (attempt 1/3):')).toBeInTheDocument();
    expect(screen.queryByText(/boom/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /message options|rewind options/i })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /expand supervisor message/i }));
    expect(screen.getByText(/boom/)).toBeInTheDocument();
  });

  it('detects unmarked history by prefix and keeps normal user messages as bubbles', () => {
    const { rerender } = render(<MessageBubble message={base} />);
    expect(screen.getByTestId('supervisor-message')).toBeInTheDocument();
    rerender(<MessageBubble message={{ ...base, text: 'hello', source: 'user' }} />);
    expect(screen.queryByTestId('supervisor-message')).not.toBeInTheDocument();
    expect(screen.getByText('hello')).toBeInTheDocument();
  });
});

describe('MessageBubble user message action menu', () => {
  const userMessage = (text = 'Hello world'): ChatMessage => ({
    id: 'u-1',
    role: 'user',
    source: 'user',
    text,
    createdAt: '2026-01-01T00:00:00.000Z',
  });

  let originalClipboard: PropertyDescriptor | undefined;

  beforeEach(() => {
    vi.restoreAllMocks();
    originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  });

  afterEach(() => {
    if (originalClipboard) {
      Object.defineProperty(navigator, 'clipboard', originalClipboard);
    } else {
      Reflect.deleteProperty(navigator, 'clipboard');
    }
  });

  it('shows menu trigger with Copy only when there is no checkpoint', () => {
    const { container } = render(<MessageBubble message={userMessage('Just text')} />);
    const wrapper = container.firstElementChild as HTMLElement;
    expect(wrapper.className).toContain('flex-col');
    expect(wrapper.className).toContain('items-end');

    const trigger = screen.getByRole('button', { name: 'Message options' });
    fireEvent.click(trigger);

    const menu = screen.getByRole('menu');
    expect(menu.className).toContain('right-0');
    expect(screen.getByRole('menuitem', { name: 'Copy' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: /Rewind to here/i })).not.toBeInTheDocument();
  });

  it('shows Copy and Rewind to here with file count, respects rewindDisabled, and calls onRewind', () => {
    const onRewind = vi.fn();
    const checkpoint = { seq: 3, createdAt: '2026-01-01T00:00:00.000Z', filesChanged: ['a.ts', 'b.ts'] };
    const { rerender } = render(
      <MessageBubble message={userMessage('Check this')} checkpoint={checkpoint} rewindDisabled onRewind={onRewind} />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Message options' }));
    expect(screen.getByRole('menuitem', { name: 'Copy' })).toBeInTheDocument();
    const disabledRewind = screen.getByRole('menuitem', { name: /Rewind to here/i });
    expect(disabledRewind).toBeDisabled();
    expect(screen.getByText('2 files changed')).toBeInTheDocument();
    fireEvent.click(disabledRewind);
    expect(onRewind).not.toHaveBeenCalled();

    rerender(
      <MessageBubble message={userMessage('Check this')} checkpoint={checkpoint} onRewind={onRewind} />,
    );
    const enabledRewind = screen.getByRole('menuitem', { name: /Rewind to here/i });
    expect(enabledRewind).toBeEnabled();
    fireEvent.click(enabledRewind);
    expect(onRewind).toHaveBeenCalledWith(checkpoint);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('copies user message text and shows Copied feedback', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    render(<MessageBubble message={userMessage('Copy me')} />);

    fireEvent.click(screen.getByRole('button', { name: 'Message options' }));
    fireEvent.click(screen.getByRole('menuitem', { name: 'Copy' }));

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('Copy me');
      expect(screen.getByText('Copied')).toBeInTheDocument();
    });
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('closes the menu on Escape and outside pointerdown', () => {
    render(<MessageBubble message={userMessage('Dismiss me')} />);
    const trigger = screen.getByRole('button', { name: 'Message options' });

    fireEvent.click(trigger);
    expect(screen.getByRole('menu')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();

    fireEvent.click(trigger);
    expect(screen.getByRole('menu')).toBeInTheDocument();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
  });

  it('opens the menu upward (bottom-8) when near the bottom of its scroll container', () => {
    render(
      <div style={{ overflowY: 'auto' }} data-testid="scroll-parent">
        <MessageBubble message={userMessage('Bottom message')} />
      </div>,
    );
    const scrollParent = screen.getByTestId('scroll-parent');
    const trigger = screen.getByRole('button', { name: 'Message options' });

    vi.spyOn(scrollParent, 'getBoundingClientRect').mockReturnValue({
      top: 0,
      bottom: 500,
      left: 0,
      right: 390,
      width: 390,
      height: 500,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue({
      top: 440,
      bottom: 468,
      left: 340,
      right: 368,
      width: 28,
      height: 28,
      x: 340,
      y: 440,
      toJSON: () => ({}),
    });

    fireEvent.click(trigger);
    const menu = screen.getByRole('menu');
    expect(menu.className).toContain('bottom-8');
    expect(menu.className).toContain('right-0');
    expect(menu.className).not.toContain('top-8');
  });
});
