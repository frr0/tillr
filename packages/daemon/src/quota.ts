import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { AgentQuota, QuotaResponse } from '@shellgui/shared';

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

async function fetchSingleQuota(
  binary: string,
  args: string[],
  parser: (out: string) => ParsedQuota,
): Promise<AgentQuota> {
  const updatedAt = new Date().toISOString();
  try {
    const { stdout } = await execFileAsync(binary, args, {
      timeout: 15000,
      env: { ...process.env, FORCE_COLOR: '0' },
    });
    const parsed = parser(stdout);
    return { ...parsed, updatedAt };
  } catch (err) {
    return {
      fiveHourRemaining: null,
      weeklyRemaining: null,
      updatedAt,
      error: (err as Error).message,
    };
  }
}

export class QuotaService {
  private cache: { value: QuotaResponse; expiresAt: number } | null = null;
  private inflight: Promise<QuotaResponse> | null = null;

  constructor(private readonly ttlMs: number = 60_000) {}

  async getQuota(forceRefresh = false): Promise<QuotaResponse> {
    if (!forceRefresh && this.cache && Date.now() < this.cache.expiresAt) {
      return this.cache.value;
    }
    if (this.inflight) return this.inflight;

    this.inflight = Promise.all([
      fetchSingleQuota('agy', ['--print', '/usage'], parseAgyUsage),
      fetchSingleQuota('claude', ['--no-session-persistence', '--print', '/usage'], parseClaudeUsage),
    ])
      .then(([agy, claude]) => {
        const value: QuotaResponse = { agy, claude };
        this.cache = { value, expiresAt: Date.now() + this.ttlMs };
        return value;
      })
      .finally(() => {
        this.inflight = null;
      });

    return this.inflight;
  }
}
