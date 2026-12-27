// Shapes shared by every Settings section: change them here, not per screen.

/** Buttons, tabs, chips, text fields and inline status boxes. */
export const CONTROL_RADIUS = 'rounded-md';
export const CARD_RADIUS = 'rounded-xl';

/** Full-height controls (44 px): buttons sitting next to a field, full-width buttons, chips. */
export const CONTROL = `min-h-11 min-w-11 ${CONTROL_RADIUS}`;

/** Text fields, selects, textareas and search bars. */
export const FIELD = `min-h-11 min-w-0 ${CONTROL_RADIUS} border border-white/[0.1] bg-[#0a0a0b] px-3 text-sm text-[#f4f4f5] placeholder:text-zinc-500 focus:border-white/[0.25] focus:outline-none disabled:opacity-50`;

const FOCUS_RING = 'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-zinc-300';

// The visible button is 32 px; the ::before stretches the tap target to 44 px (30 px padding box
// + 7 px per side) and the vertical margin reserves that room, so tap targets never overlap.
export const COMPACT_BUTTON = `relative my-1.5 inline-flex min-h-8 min-w-11 items-center justify-center ${CONTROL_RADIUS} border px-3 text-xs transition-colors before:absolute before:inset-x-0 before:-inset-y-[7px] before:content-[''] ${FOCUS_RING} disabled:opacity-50 aria-disabled:opacity-50`;

/** Tabs and filter chips. */
export function tabClass(selected: boolean): string {
  const tone = selected
    ? 'border-white/[0.22] bg-white/[0.1] text-[#f4f4f5]'
    : 'border-white/[0.1] text-zinc-400 hover:bg-white/[0.04]';
  return `${CONTROL} shrink-0 whitespace-nowrap border px-3 text-sm transition-colors ${FOCUS_RING} disabled:opacity-50 ${tone}`;
}
