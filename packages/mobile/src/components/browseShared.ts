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

export const SECONDARY_BUTTON =
  'inline-flex min-h-11 items-center justify-center rounded-md bg-white/[0.06] hover:bg-white/[0.1] px-3 text-xs text-zinc-300 transition-colors disabled:opacity-50';
export const PRIMARY_BUTTON =
  'inline-flex min-h-11 items-center justify-center rounded-md bg-accent/20 hover:bg-accent/30 border border-accent/30 px-4 text-xs font-medium text-accent-soft disabled:opacity-50 aria-disabled:opacity-50';
