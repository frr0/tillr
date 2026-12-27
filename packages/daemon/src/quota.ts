import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { AgentQuota, QuotaResponse } from '@tillr/shared';
import { ClaudeQuota } from './claudeQuota.js';
import { onClaudeLimits, recordAgyQuota } from './usageLine.js';

const execFileAsync = promisify(execFile);

export type ParsedQuota = Pick<
  AgentQuota,
  'fiveHourRemaining' | 'weeklyRemaining' | 'fiveHourResets' | 'weeklyResets' | 'secondary'
>;

export function parseAgyUsage(output: string): ParsedQuota {
  let fiveHourRemaining: number | null = null;
  let weeklyRemaining: number | null = null;
  let fiveHourResets: string | undefined;
  let weeklyResets: string | undefined;

  let claudeFiveHour: number | null = null;
  let claudeWeekly: number | null = null;
  let claudeFiveResets: string | undefined;
  let claudeWeeklyResets: string | undefined;

  for (const line of output.split(/\r?\n/)) {
    const isGemini = /Gemini Models/i.test(line);
    const isClaude = !isGemini && /Claude/i.test(line);
    if (!isGemini && !isClaude) continue;

    const fiveMatch = /Five Hour Limit Remaining\s+(\d+)%(?:\s+(.+))?/i.exec(line);
    if (fiveMatch) {
      const pct = Math.max(0, Math.min(100, Number(fiveMatch[1])));
      const reset = fiveMatch[2]?.trim() || undefined;
      if (isGemini) {
        fiveHourRemaining = pct;
        if (reset) fiveHourResets = reset;
      } else {
        claudeFiveHour = pct;
        if (reset) claudeFiveResets = reset;
      }
      continue;
    }

    const weekMatch = /Weekly Limit Remaining\s+(\d+)%(?:\s+(.+))?/i.exec(line);
    if (weekMatch) {
      const pct = Math.max(0, Math.min(100, Number(weekMatch[1])));
      const reset = weekMatch[2]?.trim() || undefined;
      if (isGemini) {
        weeklyRemaining = pct;
        if (reset) weeklyResets = reset;
      } else {
        claudeWeekly = pct;
        if (reset) claudeWeeklyResets = reset;
      }
    }
  }

  const secondary =
    claudeFiveHour !== null || claudeWeekly !== null
      ? {
          label: 'Claude',
          fiveHourRemaining: claudeFiveHour,
          weeklyRemaining: claudeWeekly,
          ...(claudeFiveResets ? { fiveHourResets: claudeFiveResets } : {}),
          ...(claudeWeeklyResets ? { weeklyResets: claudeWeeklyResets } : {}),
        }
      : undefined;

  return {
    fiveHourRemaining,
    weeklyRemaining,
    fiveHourResets,
    weeklyResets,
    ...(secondary ? { secondary } : {}),
  };
}

export function parseClaudeUsage(output: string): ParsedQuota {
  let fiveHourRemaining: number | null = null;
  let weeklyRemaining: number | null = null;
  let fiveHourResets: string | undefined;
  let weeklyResets: string | undefined;

  for (const line of output.split(/\r?\n/)) {
    const sessMatch = /Current session:\s*(\d+)%\s*used(?:.*?resets\s+(.+))?/i.exec(line);
    if (sessMatch) {
      fiveHourRemaining = Math.max(0, Math.min(100, 100 - Number(sessMatch[1])));
      if (sessMatch[2]?.trim()) fiveHourResets = sessMatch[2].trim();
      continue;
    }
    const weekMatch = /Current week[^:]*:\s*(\d+)%\s*used(?:.*?resets\s+(.+))?/i.exec(line);
    if (weekMatch) {
      weeklyRemaining = Math.max(0, Math.min(100, 100 - Number(weekMatch[1])));
      if (weekMatch[2]?.trim()) weeklyResets = weekMatch[2].trim();
    }
  }

  return { fiveHourRemaining, weeklyRemaining, fiveHourResets, weeklyResets };
}

/** Reads `agy --output-format json --print /usage`; plain text (older agy) is parsed as is. */
export function parseAgyUsageJson(output: string): {
  quota: ParsedQuota;
  buckets: Record<string, unknown>;
} {
  let json: any;
  try {
    json = JSON.parse(output);
  } catch {
    return { quota: parseAgyUsage(output), buckets: {} };
  }
  const buckets: Record<string, unknown> = {};
  const groups = json?.command?.data?.groups;
  for (const group of Array.isArray(groups) ? groups : []) {
    for (const bucket of Array.isArray(group?.buckets) ? group.buckets : []) {
      if (typeof bucket?.id === 'string') buckets[bucket.id] = bucket;
    }
  }
  return { quota: parseAgyUsage(String(json?.response ?? '')), buckets };
}

type QuotaEnvProvider = (agent: 'agy' | 'claude') => Record<string, string | undefined>;
const defaultQuotaEnv: QuotaEnvProvider = () => ({ ...process.env, FORCE_COLOR: '0' });

async function runCli(
  binary: string,
  args: string[],
  env: Record<string, string | undefined>,
): Promise<string> {
  const { stdout } = await execFileAsync(binary, args, {
    timeout: 30_000,
    env,
  });
  return stdout;
}

async function fetchAgyQuota(getEnv: QuotaEnvProvider = defaultQuotaEnv): Promise<ParsedQuota> {
  const out = await runCli('agy', ['--output-format', 'json', '--print', '/usage'], getEnv('agy'));
  const { quota, buckets } = parseAgyUsageJson(out);
  void recordAgyQuota(buckets);
  return quota;
}

async function fetchClaudeQuota(getEnv: QuotaEnvProvider = defaultQuotaEnv): Promise<ParsedQuota> {
  return parseClaudeUsage(
    await runCli('claude', ['--no-session-persistence', '--print', '/usage'], getEnv('claude')),
  );
}

/** How long the last good agy values stay visible while the CLI keeps failing. */
const MAX_STALE_MS = 30 * 60_000;

export interface QuotaFetchers {
  agy: () => Promise<ParsedQuota>;
  claude: () => Promise<ParsedQuota>;
}

export function createDefaultQuotaFetchers(
  getEnv: QuotaEnvProvider = defaultQuotaEnv,
): QuotaFetchers {
  return {
    agy: () => fetchAgyQuota(getEnv),
    claude: () => fetchClaudeQuota(getEnv),
  };
}

export class QuotaService {
  /** agy only: Claude has its own freshness rules (see ClaudeQuota). */
  private cache: { value: AgentQuota; expiresAt: number } | null = null;
  private inflight: Promise<AgentQuota> | null = null;
  private lastGood: AgentQuota | undefined;
  private readonly claude: ClaudeQuota;

  constructor(
    private readonly ttlMs: number = 60_000,
    private readonly fetchers: QuotaFetchers = createDefaultQuotaFetchers(),
    options: { claudeCacheFile?: string } = {},
  ) {
    this.claude = new ClaudeQuota(() => this.fetchers.claude(), options.claudeCacheFile);
  }

  invalidate(): void {
    this.cache = null;
    this.claude.invalidate();
  }

  /** Feeds the limits of a Claude `rate_limit_event`. */
  recordClaudeLimits(rateLimitInfo: unknown): void {
    this.claude.record(rateLimitInfo);
  }

  /** Records the limits seen by Claude sessions; returns the unsubscribe function. */
  listenForClaudeLimits(): () => void {
    return onClaudeLimits((info) => this.recordClaudeLimits(info));
  }

  /** A failed read keeps the last good values (with their old updatedAt) instead of blanking them. */
  private async fetchAgy(): Promise<AgentQuota> {
    const updatedAt = new Date().toISOString();
    try {
      const parsed = await this.fetchers.agy();
      if (parsed.fiveHourRemaining === null && parsed.weeklyRemaining === null) {
        throw new Error('no quota values in the CLI output');
      }
      this.lastGood = { ...parsed, updatedAt };
      return this.lastGood;
    } catch (err) {
      const error = (err as Error).message;
      console.warn(`[quota] agy: ${error}`);
      const last = this.lastGood;
      if (last && Date.now() - Date.parse(last.updatedAt) < MAX_STALE_MS) {
        return { ...last, error };
      }
      return { fiveHourRemaining: null, weeklyRemaining: null, updatedAt, error };
    }
  }

  private getAgy(forceRefresh: boolean): Promise<AgentQuota> {
    if (!forceRefresh && this.cache && Date.now() < this.cache.expiresAt) {
      return Promise.resolve(this.cache.value);
    }
    this.inflight ??= this.fetchAgy()
      .then((value) => {
        this.cache = { value, expiresAt: Date.now() + this.ttlMs };
        return value;
      })
      .finally(() => {
        this.inflight = null;
      });
    return this.inflight;
  }

  async getQuota(forceRefresh = false): Promise<QuotaResponse> {
    const [agy, claude] = await Promise.all([
      this.getAgy(forceRefresh),
      this.claude.get(forceRefresh),
    ]);
    return { agy, claude };
  }
}
