/** What the public catalogs share: README lists, their cache, paging and short-lived previews. */
import { createHash, randomBytes } from 'node:crypto';
import type { BrowseItem } from '@tillr/shared';
import { BrowseError } from './browseGithub.js';

const CATALOG_TTL_MS = 6 * 60 * 60_000;
const RETRY_MS = 5 * 60_000;
const PREVIEW_TTL_MS = 15 * 60_000;
const MAX_PREVIEWS = 8;

// Control, zero-width and bidi characters, which could disguise what the user is reading.
export const UNSAFE_CHARS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g;

/** For text that must stay as written (paths, tool names): one line, no invisible characters. */
export function literal(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').replace(UNSAFE_CHARS, '').trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/** Markdown reduced to plain text. */
export function plain(text: string, max: number): string {
  const stripped = text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<\/?[A-Za-z][^>]*>/g, '')
    .replace(/(\*\*|`)/g, '')
    .replace(/(^|[\s(])(__|[*_])([^*_]+)\2(?=$|[\s).,:;])/g, '$1$3');
  return literal(stripped, max);
}

export const itemId = (key: string) => createHash('sha256').update(key).digest('base64url').slice(0, 22);

export function slugify(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '').slice(0, 64).replace(/-+$/, '');
}

export interface ListBullet {
  name: string;
  link: string;
  /** What follows the link, still Markdown. */
  rest: string;
  category?: string;
}

/** Link bullets of one `##` section, with their `###` heading as category. */
export function parseSection(markdown: string, section: RegExp): ListBullet[] {
  const out: ListBullet[] = [];
  let inside = false;
  let fenced = false;
  let category: string | undefined;
  for (const line of markdown.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    if (fenced) continue;
    if (/^##\s/.test(line)) {
      inside = section.test(line);
      category = undefined;
    } else if (!inside) {
      continue;
    } else if (/^###\s/.test(line)) {
      category = plain(line.slice(3), 80) || undefined;
    } else {
      const m = /^\s*[-*+]\s+(?:\*\*)?\[([^\]]+)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)(?:\*\*)?\s*(?:[-–—:]\s*)?(.*)$/.exec(line);
      const name = m && plain(m[1]!, 100);
      if (name) out.push({ name, link: m[2]!, rest: m[3]!, ...(category ? { category } : {}) });
    }
  }
  return out;
}

/** A downloaded list, refreshed after a while; the previous copy is served when that fails. */
export class CatalogCache<T extends { fetchedAt: number }> {
  private cached?: T;
  private failedAt?: number;
  private refreshing?: Promise<T>;

  constructor(
    private readonly fetch: () => Promise<T>,
    private readonly label: string,
    private readonly now: () => number,
  ) {}

  async load(): Promise<T & { stale?: boolean }> {
    const cached = this.cached;
    if (cached) {
      if (this.failedAt !== undefined && this.now() - this.failedAt < RETRY_MS) return { ...cached, stale: true };
      if (this.failedAt === undefined && this.now() - cached.fetchedAt < CATALOG_TTL_MS) return cached;
    }
    this.refreshing ??= this.fetch()
      .then((next) => {
        this.failedAt = undefined;
        return (this.cached = next);
      })
      .catch((err) => {
        this.failedAt = this.now();
        throw err;
      })
      .finally(() => (this.refreshing = undefined));
    try {
      return await this.refreshing;
    } catch (err) {
      if (cached) return { ...cached, stale: true };
      throw err instanceof BrowseError
        ? err
        : new BrowseError(502, `Could not load the ${this.label} catalog: ${(err as Error).message}`);
    }
  }
}

/** One page of the entries matching every word of `q`, those matching by name first. */
export function searchPage<E extends { item: Pick<BrowseItem, 'name' | 'summary' | 'category' | 'repo'> }>(
  entries: readonly E[],
  q: string,
  offset: number,
  limit: number,
): { page: E[]; total: number } {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const matches: { entry: E; rank: number }[] = [];
  for (const entry of entries) {
    const { name, summary, category, repo } = entry.item;
    const all = [name, summary, category, repo].join('\n').toLowerCase();
    if (!words.every((w) => all.includes(w))) continue;
    matches.push({ entry, rank: words.every((w) => name.toLowerCase().includes(w)) ? 0 : 1 });
  }
  matches.sort((a, b) => a.rank - b.rank);
  return { page: matches.slice(offset, offset + limit).map((m) => m.entry), total: matches.length };
}

/** What was shown to the user, kept for a short while so that exactly that gets installed. */
export class PreviewStore<T> {
  private readonly previews = new Map<string, { value: T; expires: number }>();

  constructor(private readonly now: () => number) {}

  add(value: T): string {
    this.prune();
    const id = randomBytes(24).toString('base64url');
    this.previews.set(id, { value, expires: this.now() + PREVIEW_TTL_MS });
    while (this.previews.size > MAX_PREVIEWS) this.previews.delete(this.previews.keys().next().value!);
    return id;
  }

  get(id: string): T | undefined {
    this.prune();
    return this.previews.get(id)?.value;
  }

  delete(id: string): void {
    this.previews.delete(id);
  }

  private prune(): void {
    for (const [id, p] of this.previews) if (p.expires <= this.now()) this.previews.delete(id);
  }
}
