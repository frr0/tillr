import { describe, expect, it } from 'vitest';
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from '../src/components/browseShared';

describe('Extensions Browse buttons', () => {
  it('are neutral, small, and keep a 44px non-overlapping tap target', () => {
    for (const cls of [PRIMARY_BUTTON, SECONDARY_BUTTON]) {
      expect(cls).not.toMatch(/(?:^|\s|:)(?:bg|text)-accent(?!-soft)|orange/);
      // 32px visible, 44px tap target, and the 6px margin that reserves it.
      for (const name of ['min-h-8', 'min-w-11', 'relative', 'before:absolute', 'before:-inset-y-[7px]', 'my-1.5']) {
        expect(cls.split(' ')).toContain(name);
      }
      expect(cls).toContain('focus-visible:outline-2');
      expect(cls).toContain('disabled:opacity-50');
    }
    expect(PRIMARY_BUTTON).toContain('bg-accent-soft');
    expect(SECONDARY_BUTTON).not.toContain('bg-accent-soft');
  });
});
