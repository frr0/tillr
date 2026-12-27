import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { Linkify } from '../src/components/Linkify';
import { MessageBubble } from '../src/components/MessageBubble';
import { ToolCallCard } from '../src/components/ToolCallCard';

describe('Linkify', () => {
  it('keeps the literal text and excludes trailing punctuation', () => {
    const text = '**a** (https://en.wikipedia.org/wiki/Foo_(bar)).\n  obsidian://open?file=x, file:///etc';
    const { container } = render(<div><Linkify text={text} /></div>);
    expect(container.textContent).toBe(text);
    const links = screen.getAllByRole('link');
    expect(links.map((a) => a.getAttribute('href'))).toEqual([
      'https://en.wikipedia.org/wiki/Foo_(bar)',
      'obsidian://open?file=x',
    ]);
    expect(links[0]).toHaveAttribute('target', '_blank');
    expect(links[0]).toHaveAttribute('rel', 'noopener noreferrer');
    expect(links[1]).not.toHaveAttribute('target');
  });

  it('strips the same trailing punctuation as the TUI', () => {
    render(<Linkify text={"http://a.dev/x'*]}). http://a.dev/[1]{2}"} />);
    expect(screen.getAllByRole('link').map((a) => a.getAttribute('href'))).toEqual([
      'http://a.dev/x',
      'http://a.dev/[1]{2}',
    ]);
  });

  it('does not propagate link taps to the enclosing element', () => {
    const onClick = vi.fn();
    render(
      <div onClick={onClick}>
        <Linkify text="go to https://example.com" />
      </div>,
    );
    fireEvent.click(screen.getByRole('link'));
    expect(onClick).not.toHaveBeenCalled();
  });

  it('links user messages and tool output', () => {
    render(
      <>
        <MessageBubble message={{ id: 'u', role: 'user', text: 'see https://a.dev/u', createdAt: '' }} />
        <ToolCallCard tool={{ id: 't', name: 'Bash', input: {}, status: 'done', output: 'at https://a.dev/o\n' }} />
      </>,
    );
    fireEvent.click(screen.getByRole('button', { name: /Bash/ }));
    expect(screen.getByRole('link', { name: 'https://a.dev/u' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'https://a.dev/o' })).toBeInTheDocument();
  });
});
