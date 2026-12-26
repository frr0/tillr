/** The only network access of the extension browser: anonymous GitHub reads, no user data sent. */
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

export async function githubFetch(
  fetcher: BrowseFetcher,
  url: string,
  opts: { method?: string; accept?: string; timeoutMs?: number } = {},
): Promise<Response> {
  const signal = AbortSignal.timeout(opts.timeoutMs ?? 15_000);
  let target = new URL(url);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const allowed = target.hostname === API_HOST || target.hostname === RAW_HOST;
    if (!allowed || target.protocol !== 'https:' || target.port || target.username || target.password) {
      throw new BrowseError(502, 'GitHub redirected to an unexpected address');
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
  throw new BrowseError(502, 'Too many redirects from GitHub');
}

/** Reads the body, giving up as soon as it gets larger than `max`. */
async function readCapped(res: Response, max: number): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = res.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) {
      await reader.cancel();
      throw new BrowseError(502, 'GitHub sent more data than expected');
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
): Promise<Buffer> {
  try {
    const res = await githubFetch(fetcher, url, { accept, timeoutMs: 30_000 });
    if (!res.ok) {
      await res.body?.cancel();
      const limited = res.status === 403 || res.status === 429;
      throw new BrowseError(
        502,
        limited
          ? `GitHub rate limit reached (HTTP ${res.status}): try again later`
          : `GitHub returned HTTP ${res.status}`,
      );
    }
    return await readCapped(res, max);
  } catch (err) {
    if (err instanceof BrowseError) throw err;
    throw new BrowseError(502, `Could not reach GitHub: ${(err as Error).message}`);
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
