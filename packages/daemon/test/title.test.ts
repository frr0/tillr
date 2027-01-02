import { describe, expect, it } from 'vitest';
import { truncateTitle } from '../src/history/title.js';

describe('truncateTitle', () => {
  it.each([
    ['# Heading', 'Heading'],
    ['### Heading\n\nBody', 'Heading Body'],
    ['> quoted\n> > nested', 'quoted nested'],
    ['- one\n* two\n+ three\n1. four\n2) five', 'one two three four five'],
    ['- [x] done task', 'done task'],
    ['Run this:\n```ts\nconst a = __dirname;\n# not a heading\n```', 'Run this: const a = __dirname; # not a heading'],
    ['**bold** and __very bold__', 'bold and very bold'],
    ['*italic* and _also italic_, ***both***', 'italic and also italic, both'],
    ['~~gone~~ text', 'gone text'],
    ['**Goal:** ship **`v2` now**.', 'Goal: ship v2 now.'],
    ['use `snake_case_name` and `**kwargs**`', 'use snake_case_name and **kwargs**'],
    ['see [the docs](https://a.b/c_(d)) and ![a logo](logo.png "Logo")', 'see the docs and a logo'],
    ['above\n\n---\n\nbelow', 'above below'],
  ])('strips Markdown from %j', (input, expected) => {
    expect(truncateTitle(input)).toBe(expected);
  });

  it.each([
    'snake_case_name',
    '__init__.py',
    'call __init__ and __main__',
    '2 * 3 * 4',
    '2**8 and 3**2',
    'src/**/*.ts',
    'src/**/*.ts and test/**/*.ts',
    '**/*.ts and **/*.js',
    '*.ts and *.js',
    'pass *args, **kwargs',
    'C# code',
    '#470 fix',
    'a_b and c_d',
    '_id field of user_id',
    '-v flag',
    '>5 errors',
    'a ~ b ~ c',
    'array[0] (first)',
    'handlers[key](event, payload)',
    'an unmatched ` backtick',
  ])('leaves %j unchanged', (title) => {
    expect(truncateTitle(title)).toBe(title);
  });

  it('keeps a message made only of markers', () => {
    expect(truncateTitle('```')).toBe('```');
    expect(truncateTitle('---')).toBe('---');
    expect(truncateTitle('  \n ')).toBe('');
  });

  it('collapses whitespace and truncates after stripping', () => {
    expect(truncateTitle('a  \n\t b')).toBe('a b');
    expect(truncateTitle(`**${'x'.repeat(80)}**`)).toBe('x'.repeat(80));
    expect(truncateTitle('x'.repeat(81))).toBe(`${'x'.repeat(77)}...`);
  });

  it.each(['*a ', '**a ', '_a ', '__a ', '[', '[a](', '`', '~~a ', '> ', '\n'])(
    'stays fast on a huge message of repeated %j',
    (unit) => {
      const started = performance.now();
      truncateTitle(unit.repeat(500_000));
      expect(performance.now() - started).toBeLessThan(1000);
    },
  );
});
