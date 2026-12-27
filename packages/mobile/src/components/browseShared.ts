import type { BrowseKind } from '@tillr/shared';

export const KIND_NOUN: Record<BrowseKind, string> = { mcp: 'MCP server', skill: 'skill' };

/** Catalog URLs are untrusted: only https ones are ever offered or opened. */
export function isHttps(url: string | undefined): url is string {
  if (!url) return false;
  try {
    return new URL(url).protocol === 'https:';
  } catch {
    return false;
  }
}

export function openHttps(url: string): void {
  if (isHttps(url)) window.open(url, '_blank', 'noopener,noreferrer');
}

// The visible button is 32 px; the ::before stretches the tap target to 44 px (30 px padding box
// + 7 px per side) and the vertical margin reserves that room, so tap targets never overlap.
const BUTTON_BASE =
  "relative my-1.5 inline-flex min-h-8 min-w-11 items-center justify-center rounded-md border px-3 text-xs transition-colors before:absolute before:inset-x-0 before:-inset-y-[7px] before:content-[''] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-zinc-300 disabled:opacity-50 aria-disabled:opacity-50";
export const SECONDARY_BUTTON = `${BUTTON_BASE} border-white/[0.1] hover:bg-white/[0.08] text-zinc-300`;
export const PRIMARY_BUTTON = `${BUTTON_BASE} border-white/[0.22] bg-white/[0.16] hover:bg-white/[0.24] font-medium text-[#f4f4f5]`;
