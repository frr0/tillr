import { describe, expect, it } from 'vitest';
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
  it('gives buttons, fields, tabs and chips one radius', () => {
    for (const cls of [COMPACT_BUTTON, CONTROL, FIELD, PRIMARY_BUTTON, SECONDARY_BUTTON, tabClass(true), tabClass(false)]) {
      expect(radii(cls)).toEqual([CONTROL_RADIUS]);
    }
    expect(CARD_RADIUS).not.toBe(CONTROL_RADIUS);
    expect(radii(FIELD_BOX)).toEqual([BOX_RADIUS]);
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
