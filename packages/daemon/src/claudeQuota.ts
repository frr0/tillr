import fs from 'node:fs';
import path from 'node:path';
import type { AgentQuota } from '@tillr/shared';
import type { ParsedQuota } from './quota.js';
import { parseResetTime } from './scheduler/quotaReset.js';

/** A snapshot this recent is reused instead of spawning the CLI. */
const FRESH_MS = 2 * 60_000;
/** Minimum gap between CLI reads for non-forced (UI) polling. */
const MIN_CLI_INTERVAL_MS = 5 * 60_000;
/** Pause after a failed read: the usage endpoint is likely rate limited. */
const BACKOFF_MS = 18 * 60_000;
/** How long the last known values stay usable. */
const MAX_STALE_MS = 30 * 60_000;
const UNAVAILABLE = 'Claude usage is temporarily unavailable (rate limited or no data)';

const WINDOW_KEYS = ['fiveHour', 'weekly'] as const;
type WindowKey = (typeof WINDOW_KEYS)[number];

interface Window {
  remaining: number;
  resets?: string;
  resetsAtMs?: number;
  /** When the value was read. */
  at: number;
}
type Snapshot = Partial<Record<WindowKey, Window>>;
type Reading = Partial<Record<WindowKey, Omit<Window, 'at'>>>;

/** Same shape as the Claude CLI reset strings (daemon local time), so UIs show them alike. */
function formatReset(epochMs: number): string {
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (!timeZone) return new Date(epochMs).toISOString();
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone,
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    })
      .formatToParts(new Date(epochMs))
      .map((p) => [p.type, p.value]),
  );
  return `${parts.month} ${parts.day}, ${parts.hour}:${parts.minute}${parts.dayPeriod.toLowerCase()} (${timeZone})`;
}

function readingFromEvent(rateLimitInfo: unknown): Reading {
  const windows = (rateLimitInfo as { unifiedWindows?: Record<string, any> } | undefined)?.unifiedWindows;
  const reading: Reading = {};
  for (const [key, name] of [['fiveHour', 'five_hour'], ['weekly', 'seven_day']] as const) {
    const win = windows?.[name];
    if (!Number.isFinite(win?.utilization)) continue;
    const validReset = win.resetsAt > 0 && Number.isFinite(new Date(win.resetsAt * 1000).getTime());
    const resetsAtMs = validReset ? win.resetsAt * 1000 : undefined;
    reading[key] = {
      remaining: Math.max(0, Math.min(100, Math.round(100 - win.utilization * 100))),
      ...(resetsAtMs !== undefined ? { resets: formatReset(resetsAtMs), resetsAtMs } : {}),
    };
  }
  return reading;
}

function readingFromCli(parsed: ParsedQuota, nowMs: number): Reading {
  const reading: Reading = {};
  for (const key of WINDOW_KEYS) {
    const remaining = parsed[`${key}Remaining`];
    if (remaining === null) continue;
    const resets = parsed[`${key}Resets`];
    const resetsAtMs = parseResetTime(resets, nowMs);
    reading[key] = {
      remaining,
      ...(resets ? { resets } : {}),
      ...(resetsAtMs !== null ? { resetsAtMs } : {}),
    };
  }
  return reading;
}

function load(file: string): Snapshot {
  const snapshot: Snapshot = {};
  try {
    const json = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const key of WINDOW_KEYS) {
      const win = json?.[key];
      if (!Number.isFinite(win?.remaining) || !Number.isFinite(win?.at)) continue;
      snapshot[key] = {
        remaining: win.remaining,
        at: win.at,
        ...(typeof win.resets === 'string' ? { resets: win.resets } : {}),
        ...(Number.isFinite(win.resetsAtMs) ? { resetsAtMs: win.resetsAtMs } : {}),
      };
    }
  } catch {
    // Missing or corrupt: start empty.
  }
  return snapshot;
}

/**
 * Claude quota from two sources: rate limit events of running sessions and, sparingly, the CLI
 * (whose usage endpoint is rate limited). The last known values survive restarts in `cacheFile`.
 */
export class ClaudeQuota {
  private snapshot: Snapshot;
  private lastCliAt = -Infinity;
  private backoffUntil = 0;
  private generation = 0;
  private inflight: Promise<void> | null = null;

  constructor(
    private readonly fetch: () => Promise<ParsedQuota>,
    private readonly cacheFile?: string,
  ) {
    this.snapshot = cacheFile ? load(cacheFile) : {};
  }

  record(rateLimitInfo: unknown): void {
    this.merge(readingFromEvent(rateLimitInfo), Date.now());
  }

  invalidate(): void {
    this.generation++;
    this.snapshot = {};
    this.lastCliAt = -Infinity;
    this.backoffUntil = 0;
    this.inflight = null;
    if (!this.cacheFile) return;
    try {
      fs.rmSync(this.cacheFile, { force: true });
    } catch (err) {
      console.warn(`[quota] claude cache not removed: ${(err as Error).message}`);
    }
  }

  async get(force: boolean): Promise<AgentQuota> {
    if (this.shouldReadCli(force)) {
      const read: Promise<void> = this.readCli().finally(() => {
        if (this.inflight === read) this.inflight = null;
      });
      this.inflight = read;
    }
    if (this.inflight) await this.inflight;
    return this.view();
  }

  private shouldReadCli(force: boolean): boolean {
    const now = Date.now();
    if (this.inflight || now < this.backoffUntil) return false;
    const { fiveHour, weekly } = this.snapshot;
    const fresh =
      now - this.lastCliAt < FRESH_MS ||
      (!!fiveHour && !!weekly && now - Math.min(fiveHour.at, weekly.at) < FRESH_MS);
    return !fresh && (force || now - this.lastCliAt >= MIN_CLI_INTERVAL_MS);
  }

  private async readCli(): Promise<void> {
    const startedAt = Date.now();
    const generation = this.generation;
    this.lastCliAt = startedAt;
    try {
      const reading = readingFromCli(await this.fetch(), startedAt);
      if (generation !== this.generation) return;
      if (Object.keys(reading).length === 0) throw new Error('no quota values in the CLI output');
      this.merge(reading, startedAt);
    } catch (err) {
      if (generation !== this.generation) return;
      this.backoffUntil = Date.now() + BACKOFF_MS;
      console.warn(`[quota] claude: ${(err as Error).message}`);
    }
  }

  /** Updates only the windows present in the reading. */
  private merge(reading: Reading, at: number): void {
    let changed = false;
    for (const key of WINDOW_KEYS) {
      const next = reading[key];
      const previous = this.snapshot[key];
      if (!next || (previous && previous.at > at)) continue;
      const keepReset = next.resets === undefined && (previous?.resetsAtMs ?? 0) > at;
      this.snapshot[key] = {
        ...(keepReset ? { resets: previous!.resets, resetsAtMs: previous!.resetsAtMs } : {}),
        ...next,
        at,
      };
      changed = true;
    }
    if (changed) this.persist();
  }

  private persist(): void {
    if (!this.cacheFile) return;
    const tmp = `${this.cacheFile}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.cacheFile), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify(this.snapshot), { mode: 0o600 });
      fs.renameSync(tmp, this.cacheFile);
    } catch (err) {
      console.warn(`[quota] claude cache not saved: ${(err as Error).message}`);
    }
  }

  private view(): AgentQuota {
    const now = Date.now();
    const quota: AgentQuota = { fiveHourRemaining: null, weeklyRemaining: null, updatedAt: '' };
    let oldest = Infinity;
    for (const key of WINDOW_KEYS) {
      const win = this.snapshot[key];
      if (!win || now - win.at >= MAX_STALE_MS) continue;
      oldest = Math.min(oldest, win.at);
      // A value read before a reset that has since passed is obsolete.
      if (win.resetsAtMs !== undefined && win.at < win.resetsAtMs && win.resetsAtMs <= now) {
        quota[`${key}Remaining`] = 100;
        continue;
      }
      quota[`${key}Remaining`] = win.remaining;
      if (win.resets) quota[`${key}Resets`] = win.resets;
    }
    if (oldest === Infinity) {
      return { ...quota, updatedAt: new Date(now).toISOString(), error: UNAVAILABLE };
    }
    return { ...quota, updatedAt: new Date(oldest).toISOString() };
  }
}
