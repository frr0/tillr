/**
 * Conversation titles for the chat list, derived from a first message that may be Markdown
 * (e.g. a handoff note). Deliberately conservative: anything that could be code, a path, an
 * identifier or arithmetic is left as it is.
 */

/** Only this much of a message can end up in a title; bounding it keeps the regexes cheap. */
const MAX_INPUT = 4000;

/** Emphasis markers, each capturing the text they wrap. Applied in order. */
const EMPHASIS: RegExp[] = [
  /(?<![\w*\\/.])\*\*\*(?![\s*/.])([^*\n]+?)(?<![\s/])\*\*\*(?![\w*\\/])/g,
  /(?<![\w*\\/.])\*\*(?![\s*/])((?:[^*\n]|\*(?!\*))+?)(?<![\s/])\*\*(?![\w*\\/])/g,
  // Requires a space inside, so that dunder names such as __init__ survive.
  /(?<![\w\\/.])__(?![\s_])([^_\s]*[^\S\n][^_\n]*)(?<![\s_])__(?![\w\\/]|\.\w)/g,
  /(?<![\w*\\/.])\*(?![\s*/.])([^*\n]+?)(?<![\s/])\*(?![\w*\\/])/g,
  /(?<![\w\\/.])_(?![\s_])([^_\n]+?)(?<![\s_])_(?![\w\\/]|\.\w)/g,
  /(?<![\w~\\])~~(?![\s~])([^~\n]+?)(?<![\s~])~~(?![\w~])/g,
];

/** Inline links and images. The destination has no spaces, so `a[i](x, y)` is not a link. */
const LINK =
  /(?<![\w\]\\])!?\[([^[\]\n]*)\]\((?:[^()\s]|\([^()\s]*\))+(?:[ \t]+"[^"\n]*")?\)/g;

function stripInline(line: string): string {
  // Set code spans aside so that their content is never read as Markdown.
  const code: string[] = [];
  let out = line.replace(/(?<!`)(`+)(?!`)(.+?)(?<!`)\1(?!`)/g, (_, _ticks, body: string) => {
    code.push(body.trim());
    return `\0${code.length - 1}\0`;
  });
  out = out.replace(LINK, '$1');
  for (const pattern of EMPHASIS) out = out.replace(pattern, '$1');
  return out.replace(/\0(\d+)\0/g, (_, index: string) => code[Number(index)] ?? '');
}

function stripMarkdown(text: string): string {
  const out: string[] = [];
  let fenced = false;
  for (const line of text.replaceAll('\0', '').split('\n')) {
    if (/^\s*(?:```|~~~)[^`]*$/.test(line)) {
      fenced = !fenced;
    } else if (fenced) {
      out.push(line);
    } else if (!/^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      const bare = line
        .replace(/^(?:\s{0,3}>[ \t]+)+/, '')
        .replace(/^\s{0,3}#{1,6}[ \t]+/, '')
        .replace(/^\s*(?:[-*+]|\d{1,3}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/, '');
      out.push(stripInline(bare));
    }
  }
  return out.join('\n');
}

function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function truncateTitle(text: string): string {
  const head = text.trimStart().slice(0, MAX_INPUT);
  // A message made only of markers keeps them rather than losing its title.
  const clean = collapse(stripMarkdown(head)) || collapse(head);
  return clean.length > 80 ? clean.slice(0, 77) + '...' : clean;
}
