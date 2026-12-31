import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');
const sources = readdirSync(join(root, 'src'), { recursive: true, encoding: 'utf8' })
  .filter((file) => /\.tsx?$/.test(file))
  .map((file) => `src/${file}`);

const css = read('src/index.css');
const LIGHT_BLOCK = /@theme \{([^}]*)\}/;
const DARK_BLOCK = /@media \(prefers-color-scheme: dark\) \{\s*:root \{([^}]*)\}\s*\}/;

const UTILITY = '(?:bg|text|border(?:-[trblxy])?|ring(?:-offset)?|divide|outline|placeholder|from|to|via|fill|stroke|accent|caret|shadow|decoration)';
const PALETTE =
  'slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose';

const FORBIDDEN: [string, RegExp][] = [
  ['default palette colour', new RegExp(`(?<![\\w-])${UTILITY}-(?:${PALETTE})-\\d+`, 'g')],
  ['white or black utility', new RegExp(`(?<![\\w-])${UTILITY}-(?:white|black)(?![\\w-])`, 'g')],
  ['hex colour', /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})\b/g],
  ['rgb colour', /\b(?:rgba?|hsla?|oklch)\(/g],
  ['dark variant', /(?<![\w-])dark:[\w-]+/g],
  ['radius', /(?<![\w.-])rounded(?!-(?:full|field|box|card)(?![\w-]))(?:-[\w[\]().]+)*(?![\w-])/g],
  ['radius declaration', /(?<![\w-])border-radius\s*:/g],
];

const forbidden = (file: string, code: string) =>
  FORBIDDEN.flatMap(([kind, pattern]) => (code.match(pattern) ?? []).map((m) => `${file}: ${kind} ${m}`));

function colours(block: RegExp): Record<string, string> {
  const body = css.match(block)?.[1] ?? '';
  return Object.fromEntries([...body.matchAll(/(--[\w-]*color[\w-]*): (#[0-9a-f]{6});/g)].map((m) => [m[1], m[2]]));
}

const themes = { light: colours(LIGHT_BLOCK), dark: colours(DARK_BLOCK) };

function variableFor(name: string): string {
  if (name.startsWith('bg-')) return `--background-color-${name.slice(3)}`;
  if (name === 'border') return '--border-color-default';
  if (name === 'border-strong') return '--border-color-strong';
  if (name.startsWith('text-')) return `--text-color-${name.slice(5)}`;
  return `--color-${name}`;
}

function contrast(a: string, b: string): number {
  const luminance = (hex: string) => {
    const [r, g, bl] = [1, 3, 5].map((i) => {
      const c = parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

describe('design tokens', () => {
  it('has no literal colours, dark variants or unknown radii in the sources', () => {
    const found = sources.flatMap((file) => forbidden(file, read(file)));
    found.push(...forbidden('src/index.css', css.replace(LIGHT_BLOCK, '').replace(DARK_BLOCK, '')));
    expect(sources.length).toBeGreaterThan(20);
    expect(found).toEqual([]);
  });

  it('gives every field the shared field look', () => {
    for (const [utility, radius] of [['field', 'rounded-field'], ['field-box', 'rounded-box']]) {
      const rule = css.slice(css.indexOf(`@utility ${utility} {`)).split('}')[0];
      for (const cls of [radius, 'bg-elevated', 'border-transparent', 'hover:border-strong', 'focus:border-accent', 'placeholder:text-dim']) {
        expect(rule).toContain(cls);
      }
    }
    for (const file of sources) {
      const controls = read(file).match(/<(select|input(?![^>]*type="checkbox"))\b[\s\S]*?\/?>\n/g) ?? [];
      for (const control of controls) {
        const className = control.match(/className="([^"]*)"/)?.[1];
        if (className) expect(className.split(' '), `${file}: ${control}`).toContain('field');
      }
    }
  });

  it('matches the token values in DESIGN.md', () => {
    const design = read('../../DESIGN.md');
    // brand-gold belongs to the logo, which the extension does not draw.
    const rows = [...design.matchAll(/^\| `([\w-]+)` \| `(#[0-9a-f]{6})` \| `(#[0-9a-f]{6})` \|/gm)].filter(
      ([, name]) => name !== 'brand-gold',
    );
    expect(rows.length).toBeGreaterThanOrEqual(21);
    expect(themes.dark).toEqual(Object.fromEntries(rows.map(([, name, dark]) => [variableFor(name), dark])));
    expect(themes.light).toEqual(Object.fromEntries(rows.map(([, name, , light]) => [variableFor(name), light])));
    const radii = [...design.matchAll(/^\| `(field|box|card)` \| (\d+) px \|/gm)];
    expect(radii.length).toBe(3);
    for (const [, name, px] of radii) {
      expect(css).toContain(`--radius-${name}: ${px}px;`);
    }
  });

  it.each(Object.entries(themes))('keeps text readable in the %s theme', (_, theme) => {
    const backgrounds = Object.keys(theme).filter((v) => v.startsWith('--background-color-'));
    const texts = [
      ...Object.keys(theme).filter((v) => v.startsWith('--text-color-')),
      '--color-success',
      '--color-warning',
      '--color-danger',
    ];
    const pairs = texts.flatMap((text) => backgrounds.map((bg) => [text, bg]));
    pairs.push(['--color-on-accent', '--color-accent'], ['--color-on-accent', '--color-accent-hover']);
    // DESIGN.md allows only text-muted or brighter on accent-soft.
    pairs.push(...['primary', 'body', 'muted'].map((t) => [`--text-color-${t}`, '--color-accent-soft']));
    expect(backgrounds.length).toBe(7);
    expect(texts.length).toBe(8);
    const low = pairs.filter(([text, bg]) => contrast(theme[text], theme[bg]) < 4.5);
    expect(low).toEqual([]);
  });
});
