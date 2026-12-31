import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PRIMARY_BUTTON, SECONDARY_BUTTON } from '../src/components/browseShared';
import {
  BOX_RADIUS,
  CARD_RADIUS,
  COMPACT_BUTTON,
  CONTROL,
  CONTROL_RADIUS,
  FIELD,
  FIELD_BOX,
  tabClass,
} from '../src/components/shapes';

const radii = (cls: string) => cls.split(' ').filter((c) => /^rounded/.test(c));

describe('Settings shapes', () => {
  it('gives buttons, tabs and chips one radius', () => {
    for (const cls of [COMPACT_BUTTON, CONTROL, PRIMARY_BUTTON, SECONDARY_BUTTON, tabClass(true), tabClass(false)]) {
      expect(radii(cls)).toEqual([CONTROL_RADIUS]);
    }
    expect(CARD_RADIUS).not.toBe(CONTROL_RADIUS);
  });

  it('gives every field the shared field look', () => {
    const css = readFileSync(join(__dirname, '../src/index.css'), 'utf8');
    expect(FIELD.split(' ')).toContain('field');
    expect(FIELD_BOX.split(' ')).toContain('field-box');
    for (const [utility, radius] of [['field', 'rounded-field'], ['field-box', BOX_RADIUS]]) {
      const rule = css.slice(css.indexOf(`@utility ${utility} {`)).split('}')[0];
      for (const cls of [radius, 'bg-elevated', 'border-transparent', 'hover:border-strong', 'focus:border-accent', 'placeholder:text-dim']) {
        expect(rule).toContain(cls);
      }
    }
  });

  it('keeps 44 px touch areas and visible focus and disabled states', () => {
    for (const cls of [CONTROL, FIELD, tabClass(false)]) expect(cls).toContain('min-h-11');
    expect(COMPACT_BUTTON).toContain('before:-inset-y-[7px]');
    for (const cls of [COMPACT_BUTTON, tabClass(false)]) {
      expect(cls).toContain('focus-visible:outline-2');
      expect(cls).toContain('disabled:opacity-50');
    }
  });
});
