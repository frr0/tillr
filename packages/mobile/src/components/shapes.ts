// Shapes shared by every Settings section: change them here, not per screen.

/** Buttons, tabs, chips, text fields and inline status boxes. */
export const CONTROL_RADIUS = 'rounded-full';
export const CARD_RADIUS = 'rounded-card';
/** Anything that can take more than one line: text areas, notices, popups, inset lists. */
export const BOX_RADIUS = 'rounded-box';

/** Full-height controls (44 px): buttons sitting next to a field, full-width buttons, chips. */
export const CONTROL = `min-h-11 min-w-11 ${CONTROL_RADIUS}`;

const FIELD_BASE =
  'min-h-11 min-w-0 border border-default bg-base px-3 text-sm text-primary placeholder:text-dim focus:border-strong focus:outline-none disabled:opacity-50';

/** Single-line text fields, selects and search bars. */
export const FIELD = `${CONTROL_RADIUS} ${FIELD_BASE}`;

/** Text areas. */
export const FIELD_BOX = `${BOX_RADIUS} ${FIELD_BASE}`;

const FOCUS_RING = 'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent';

// The visible button is 32 px; the ::before stretches the tap target to 44 px (30 px padding box
// + 7 px per side) and the vertical margin reserves that room, so tap targets never overlap.
export const COMPACT_BUTTON = `relative my-1.5 inline-flex min-h-8 min-w-11 items-center justify-center ${CONTROL_RADIUS} border px-3 text-xs transition-colors before:absolute before:inset-x-0 before:-inset-y-[7px] before:content-[''] ${FOCUS_RING} disabled:opacity-50 aria-disabled:opacity-50`;

/** Tabs and filter chips. */
export function tabClass(selected: boolean): string {
  const tone = selected
    ? 'border-strong bg-accent-soft text-primary'
    : 'border-default text-muted hover:bg-elevated';
  return `${CONTROL} shrink-0 whitespace-nowrap border px-3 text-sm transition-colors ${FOCUS_RING} disabled:opacity-50 ${tone}`;
}
