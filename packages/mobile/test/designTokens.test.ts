import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');
const sources = readdirSync(join(root, 'src'), { recursive: true, encoding: 'utf8' })
  .filter((file) => /\.tsx?$/.test(file))
  .map((file) => `src/${file}`);

/** The only literal colours allowed: terminal ANSI palette, logo, an alpha mask. */
function withoutAllowed(file: string, code: string): string {
  if (file === 'src/components/TillrLogo.tsx') return '';
  if (file === 'src/components/QuickTerminalSheet.tsx') return code.replace(/const THEME = \{[\s\S]*?\n\};/, '');
  if (file === 'src/components/ChatsDrawer.tsx') return code.replace(/linear-gradient\(to right, #000 [^']*'/g, '');
  return code;
}

const UTILITY = '(?:bg|text|border(?:-[trblxy])?|ring(?:-offset)?|divide|outline|placeholder|from|to|via|fill|stroke|accent|caret|shadow|decoration)';
const PALETTE =
  'slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose';

const FORBIDDEN: [string, RegExp][] = [
  ['default palette colour', new RegExp(`(?<![\\w-])${UTILITY}-(?:${PALETTE})-\\d+`, 'g')],
  ['white utility', new RegExp(`(?<![\\w-])${UTILITY}-white(?![\\w-])`, 'g')],
  // Black is only for shadows and backdrops.
  ['black utility', /(?<![\w-])(?:text|border|ring|divide|outline|fill|stroke)-black(?![\w-])/g],
  ['hex colour', /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})\b/g],
  ['rgb colour', /\b(?:rgba?|hsla?|oklch)\(/g],
  ['radius', /(?<![\w.-])rounded(?!-(?:full|field|box|card|t-card)(?![\w-]))(?:-[\w[\]().]+)*(?![\w-])/g],
];

describe('design tokens', () => {
  it('has no literal colours or unknown radii in the sources', () => {
    const found = sources.flatMap((file) => {
      const code = withoutAllowed(file, read(file));
      return FORBIDDEN.flatMap(([kind, pattern]) => (code.match(pattern) ?? []).map((m) => `${file}: ${kind} ${m}`));
    });
    expect(sources.length).toBeGreaterThan(50);
    expect(found).toEqual([]);
  });

  it('matches the token values in DESIGN.md', () => {
    const css = read('src/index.css');
    const design = read('../../DESIGN.md');
    const rows = [...design.matchAll(/^\| `([\w-]+)` \| (?:`(#[0-9a-f]{6})`|(\d+) px) \|/gm)];
    expect(rows.length).toBeGreaterThanOrEqual(24);
    for (const [, name, colour, px] of rows) {
      let variable: string;
      if (px) variable = `--radius-${name}`;
      else if (name.startsWith('bg-')) variable = `--background-color-${name.slice(3)}`;
      else if (name === 'border') variable = '--border-color-default';
      else if (name === 'border-strong') variable = '--border-color-strong';
      else if (name.startsWith('text-')) variable = `--text-color-${name.slice(5)}`;
      else variable = `--color-${name}`;
      expect(css).toContain(`${variable}: ${colour ?? `${px}px`};`);
    }
  });

  it('uses the same agent colours as the desktop theme', () => {
    const css = read('src/index.css');
    const theme = read('../../desktop/src/theme.rs');
    for (const agent of ['agy', 'claude', 'opencode', 'codex', 'copilot', 'kimi', 'grok', 'mistral', 'native']) {
      const rgb = theme.match(new RegExp(`const ${agent.toUpperCase()}: Color32 = Color32::from_rgb\\((\\d+), (\\d+), (\\d+)\\)`));
      expect(rgb, agent).not.toBeNull();
      const hex = rgb!.slice(1).map((n) => Number(n).toString(16).padStart(2, '0')).join('');
      expect(css).toContain(`--color-agent-${agent}: #${hex};`);
    }
  });
});
