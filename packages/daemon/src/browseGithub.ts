/**
 * The only network access of the extension browser: anonymous reads from a fixed list of hosts (GitHub,
 * and the MCP Registry for server lookups), no user data sent.
 */
import { createHash } from 'node:crypto';

export type BrowseFetcher = (url: string, init: RequestInit) => Promise<Response>;

const API_HOST = 'api.github.com';
const RAW_HOST = 'raw.githubusercontent.com';
const MAX_REDIRECTS = 3;
const MAX_JSON_BYTES = 30 * 1024 * 1024;

export class BrowseError extends Error {
  constructor(readonly status: 400 | 404 | 409 | 410 | 502, message: string) {
    super(message);
    this.name = 'BrowseError';
  }
}

export interface TreeEntry {
  path: string;
  mode: string;
  type: string;
  sha: string;
  size?: number;
}

const encodePath = (p: string) => p.split('/').map(encodeURIComponent).join('/');

export const rawUrl = (owner: string, repo: string, ref: string, file: string) =>
  `https://${RAW_HOST}/${encodePath(`${owner}/${repo}/${ref}/${file}`)}`;

/** Hosts one kind of request may reach, redirects included. */
export interface Origin {
  label: string;
  hosts: readonly string[];
}

const GITHUB: Origin = { label: 'GitHub', hosts: [API_HOST, RAW_HOST] };

interface FetchOptions {
  method?: string;
  accept?: string;
  timeoutMs?: number;
}

async function pinnedFetch(fetcher: BrowseFetcher, url: string, origin: Origin, opts: FetchOptions): Promise<Response> {
  const signal = AbortSignal.timeout(opts.timeoutMs ?? 15_000);
  let target = new URL(url);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const allowed = origin.hosts.includes(target.hostname);
    if (!allowed || target.protocol !== 'https:' || target.port || target.username || target.password) {
      throw new BrowseError(502, `${origin.label} redirected to an unexpected address`);
    }
    const res = await fetcher(target.href, {
      method: opts.method ?? 'GET',
      headers: { 'User-Agent': 'tillr', ...(opts.accept ? { Accept: opts.accept } : {}) },
      redirect: 'manual',
      signal,
    });
    const location = res.status >= 300 && res.status < 400 ? res.headers.get('location') : null;
    if (!location) return res;
    await res.body?.cancel();
    target = new URL(location, target);
  }
  throw new BrowseError(502, `Too many redirects from ${origin.label}`);
}

export const githubFetch = (fetcher: BrowseFetcher, url: string, opts: FetchOptions = {}) =>
  pinnedFetch(fetcher, url, GITHUB, opts);

/** Reads the body, giving up as soon as it gets larger than `max`. */
async function readCapped(res: Response, max: number, label: string): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = res.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) {
      await reader.cancel();
      throw new BrowseError(502, `${label} sent more data than expected`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

export async function download(
  fetcher: BrowseFetcher,
  url: string,
  max: number,
  accept?: string,
  origin: Origin = GITHUB,
  timeoutMs = 30_000,
): Promise<Buffer> {
  try {
    const res = await pinnedFetch(fetcher, url, origin, { accept, timeoutMs });
    if (!res.ok) {
      await res.body?.cancel();
      const limited = res.status === 403 || res.status === 429;
      throw new BrowseError(
        502,
        limited
          ? `${origin.label} rate limit reached (HTTP ${res.status}): try again later`
          : `${origin.label} returned HTTP ${res.status}`,
      );
    }
    return await readCapped(res, max, origin.label);
  } catch (err) {
    if (err instanceof BrowseError) throw err;
    throw new BrowseError(502, `Could not reach ${origin.label}: ${(err as Error).message}`);
  }
}

export async function resolveCommit(fetcher: BrowseFetcher, owner: string, repo: string, ref: string): Promise<string> {
  const url = `https://${API_HOST}/repos/${encodePath(`${owner}/${repo}`)}/commits/${encodeURIComponent(ref)}`;
  const sha = (await download(fetcher, url, 1024, 'application/vnd.github.sha')).toString('utf8').trim();
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new BrowseError(502, 'Unexpected commit payload from GitHub');
  return sha;
}

export async function fetchTree(
  fetcher: BrowseFetcher,
  owner: string,
  repo: string,
  sha: string,
): Promise<{ entries: TreeEntry[]; truncated: boolean }> {
  const url = `https://${API_HOST}/repos/${encodePath(`${owner}/${repo}`)}/git/trees/${sha}?recursive=1`;
  const body = await download(fetcher, url, MAX_JSON_BYTES, 'application/vnd.github+json');
  let parsed: { tree?: unknown; truncated?: unknown } | null = null;
  try {
    parsed = JSON.parse(body.toString('utf8'));
  } catch {
    // Rejected below.
  }
  if (!Array.isArray(parsed?.tree)) throw new BrowseError(502, 'Unexpected tree payload from GitHub');
  const entries = (parsed.tree as TreeEntry[]).filter((e) => typeof e?.path === 'string' && typeof e.sha === 'string');
  return { entries, truncated: parsed.truncated === true };
}

export const gitBlobSha = (data: Buffer) =>
  createHash('sha1').update(`blob ${data.length}\0`).update(data).digest('hex');

export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && next < items.length) {
      const i = next++;
      try {
        out[i] = await fn(items[i]!);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}
