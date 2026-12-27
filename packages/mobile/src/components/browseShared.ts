import type { BrowseKind } from '@tillr/shared';
import { COMPACT_BUTTON } from './shapes';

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

export const SECONDARY_BUTTON = `${COMPACT_BUTTON} border-white/[0.1] hover:bg-white/[0.08] text-zinc-300`;
export const PRIMARY_BUTTON = `${COMPACT_BUTTON} border-white/[0.22] bg-white/[0.16] hover:bg-white/[0.24] font-medium text-[#f4f4f5]`;
