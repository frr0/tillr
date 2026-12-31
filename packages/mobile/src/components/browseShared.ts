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

export const SECONDARY_BUTTON = `${COMPACT_BUTTON} border-default hover:bg-elevated text-body`;
/** The one primary action of a view. */
export const SOLID_BUTTON = `${COMPACT_BUTTON} border-transparent bg-accent font-medium text-on-accent hover:bg-accent-hover`;
export const PRIMARY_BUTTON = `${COMPACT_BUTTON} border-strong bg-accent-soft hover:bg-(--border-color-strong) font-medium text-primary`;
