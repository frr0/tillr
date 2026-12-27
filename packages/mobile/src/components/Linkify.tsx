import { Fragment, type ReactNode } from 'react';

const URL_START = /(?<![\p{L}\p{N}])(?:https?|obsidian):\/\/[^\s<>"`\\]+/giu;

/** Drops sentence punctuation and unbalanced closing parentheses from the end of a URL. */
function trimUrl(raw: string): string {
  let url = raw;
  for (;;) {
    const last = url.slice(-1);
    const open = { ')': '(', ']': '[', '}': '{' }[last];
    const unbalanced = open !== undefined && url.split(last).length > url.split(open).length;
    if (!unbalanced && !/^[.,;:!?'*]$/.test(last)) return url;
    url = url.slice(0, -1);
  }
}

/** Renders plain text literally, turning http(s) and obsidian URLs into links. */
export function Linkify({ text }: { text: string }) {
  const parts: ReactNode[] = [];
  let end = 0;
  for (const match of text.matchAll(URL_START)) {
    const url = trimUrl(match[0]);
    if (url.endsWith('://')) continue;
    const obsidian = url.toLowerCase().startsWith('obsidian://');
    parts.push(
      text.slice(end, match.index),
      <a
        key={match.index}
        href={url}
        {...(obsidian ? {} : { target: '_blank', rel: 'noopener noreferrer' })}
        className="text-amber-400 underline cursor-pointer"
        onClick={(e) => {
          // A tap on a link must not toggle an enclosing collapsible.
          e.stopPropagation();
          if (obsidian) {
            e.preventDefault();
            window.location.href = url;
          }
        }}
      >
        {url}
      </a>,
    );
    end = match.index + url.length;
  }
  parts.push(text.slice(end));
  return <Fragment>{parts}</Fragment>;
}
