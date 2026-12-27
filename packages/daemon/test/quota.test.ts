import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseAgyUsage, parseAgyUsageJson, parseClaudeUsage, QuotaService } from '../src/quota.js';
import { evaluateQuotaPacedPlan } from '../src/scheduler/quotaPacing.js';
import { evaluateQuotaReady, parseResetTime } from '../src/scheduler/quotaReset.js';
import { recordClaudeLimits } from '../src/usageLine.js';

describe('quota parsers', () => {
  it('parses agy 5h and weekly remaining percentages', () => {
    const sample = `Quota:
Gemini Models          Weekly Limit Remaining     69%   2026-12-16 11:10 CET
Gemini Models          Five Hour Limit Remaining  49%   2026-12-14 13:46 CET
Claude and GPT models  Weekly Limit Remaining     95%   2026-12-16 14:08 CET
Claude and GPT models  Five Hour Limit Remaining  100%`;

    expect(parseAgyUsage(sample)).toEqual({
      fiveHourRemaining: 49,
      weeklyRemaining: 69,
      fiveHourResets: '2026-12-14 13:46 CET',
      weeklyResets: '2026-12-16 11:10 CET',
      secondary: {
        label: 'Claude',
        fiveHourRemaining: 100,
        weeklyRemaining: 95,
        weeklyResets: '2026-12-16 14:08 CET',
      },
    });
  });

  it('parses claude 5h and weekly used percentages into remaining percentages', () => {
    const sample = `You are currently using your subscription to power your Claude Code usage

Current session: 9% used · 2h 46m of 5h · resets Dec 14, 2:20pm (Europe/Rome)
Current week (all models): 82% used · day 7 of 7 · resets Dec 15, 4am (Europe/Rome)`;

    expect(parseClaudeUsage(sample)).toEqual({
      fiveHourRemaining: 91,
      weeklyRemaining: 18,
      fiveHourResets: 'Dec 14, 2:20pm (Europe/Rome)',
      weeklyResets: 'Dec 15, 4am (Europe/Rome)',
    });
  });
});

describe('parseAgyUsageJson', () => {
  it('reads the text response and the raw buckets', () => {
    const bucket = { id: 'gemini-5h', remaining_fraction: 0.76 };
    const { quota, buckets } = parseAgyUsageJson(
      JSON.stringify({
        response: 'Gemini Models\tFive Hour Limit Remaining\t76%\t2026-12-19T15:58:13Z\n',
        command: { data: { groups: [{ buckets: [bucket] }] } },
      }),
    );
    expect(quota.fiveHourRemaining).toBe(76);
    expect(buckets).toEqual({ 'gemini-5h': bucket });
  });
});

describe('QuotaService', () => {
  const good = { fiveHourRemaining: 76, weeklyRemaining: 63 };
  const empty = { fiveHourRemaining: null, weeklyRemaining: null };

  it('keeps the last good values when a later read fails or comes back empty', async () => {
    let agy = async () => good as typeof good | typeof empty;
    const service = new QuotaService(0, { agy: () => agy(), claude: async () => good });
    const first = await service.getQuota(true);
    expect(first.agy).toMatchObject(good);

    agy = async () => {
      throw new Error('timed out');
    };
    expect((await service.getQuota(true)).agy).toEqual({ ...first.agy, error: 'timed out' });

    agy = async () => empty;
    expect((await service.getQuota(true)).agy).toMatchObject(good);
  });

  it('reports the error when there is no previous value', async () => {
    const service = new QuotaService(0, {
      agy: async () => Promise.reject(new Error('boom')),
      claude: async () => good,
    });
    expect((await service.getQuota()).agy).toMatchObject({ ...empty, error: 'boom' });
  });
});

describe('QuotaService Claude data', () => {
  const T0 = Date.parse('2026-12-14T10:00:00Z');
  const MIN = 60_000;
  const UNAVAILABLE = 'Claude usage is temporarily unavailable (rate limited or no data)';
  const none = { fiveHourRemaining: null, weeklyRemaining: null };
  const cli = { fiveHourRemaining: 76, weeklyRemaining: 63 };
  const sec = (ms: number) => ms / 1000;
  const limits = (five?: number, week?: number, fiveReset = T0 + 120 * MIN) => ({
    unifiedWindows: {
      ...(five !== undefined ? { five_hour: { utilization: five, resetsAt: sec(fiveReset) } } : {}),
      ...(week !== undefined ? { seven_day: { utilization: week, resetsAt: sec(T0 + 72 * 60 * MIN) } } : {}),
    },
  });

  let tmp: string;
  let file: string;
  const claudeCli = vi.fn<() => Promise<{ fiveHourRemaining: number | null; weeklyRemaining: number | null }>>();
  const make = (claudeCacheFile?: string) =>
    new QuotaService(0, { agy: async () => cli, claude: claudeCli }, { claudeCacheFile });
  const at = (minutes: number) => vi.setSystemTime(T0 + minutes * MIN);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    at(0);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    claudeCli.mockReset().mockResolvedValue(none);
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-'));
    file = path.join(tmp, 'sub', 'claude-quota.json');
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('serves stream event limits, with parseable resets, when the CLI has no values', async () => {
    const service = make();
    service.recordClaudeLimits(limits(0.25, 0.4));
    at(10);
    const { claude } = await service.getQuota(true);
    expect(claude).toMatchObject({ fiveHourRemaining: 75, weeklyRemaining: 60 });
    expect(claude.error).toBeUndefined();
    expect(claude.updatedAt).toBe(new Date(T0).toISOString());
    expect(parseResetTime(claude.fiveHourResets, Date.now())).toBe(T0 + 120 * MIN);
    expect(parseResetTime(claude.weeklyResets, Date.now())).toBe(T0 + 72 * 60 * MIN);
  });

  it('receives the limits recorded from Claude streams once subscribed', async () => {
    // Never run the real script: it records limits in the user's cache.
    vi.stubEnv('USAGE_LINE_BIN', '/nonexistent/usage-line');
    const service = make();
    const unsubscribe = service.listenForClaudeLimits();
    await recordClaudeLimits(limits(0.1, 0.2));
    unsubscribe();
    await recordClaudeLimits(limits(0.9, 0.9));
    expect((await service.getQuota(true)).claude.fiveHourRemaining).toBe(90);
    vi.unstubAllEnvs();
  });

  it('does not call the CLI while the snapshot is fresh', async () => {
    const service = make();
    service.recordClaudeLimits(limits(0.25, 0.4));
    at(1);
    await service.getQuota(true);
    await service.getQuota();
    expect(claudeCli).not.toHaveBeenCalled();
    at(3);
    await service.getQuota(true);
    expect(claudeCli).toHaveBeenCalledTimes(1);
  });

  it('calls the CLI at most every 5 minutes for non-forced polling', async () => {
    claudeCli.mockResolvedValue(cli);
    const service = make();
    for (let minute = 0; minute < 5; minute++) {
      at(minute);
      await service.getQuota();
    }
    expect(claudeCli).toHaveBeenCalledTimes(1);
    at(5);
    await service.getQuota();
    expect(claudeCli).toHaveBeenCalledTimes(2);
  });

  it('backs off after a read without values and serves the last known data', async () => {
    claudeCli.mockResolvedValueOnce(cli);
    const service = make();
    await service.getQuota(true);
    at(3);
    expect((await service.getQuota(true)).claude).toMatchObject(cli);
    at(17);
    expect((await service.getQuota(true)).claude).toMatchObject(cli);
    expect(claudeCli).toHaveBeenCalledTimes(2);
    at(22);
    await service.getQuota(true);
    expect(claudeCli).toHaveBeenCalledTimes(3);
  });

  it('merges a partial event without blanking the other window', async () => {
    const service = make();
    service.recordClaudeLimits(limits(0.25, 0.4));
    at(1);
    service.recordClaudeLimits(limits(0.5));
    expect((await service.getQuota()).claude).toMatchObject({ fiveHourRemaining: 50, weeklyRemaining: 60 });
  });

  it('treats a window whose reset has passed as fully available', async () => {
    const service = make();
    service.recordClaudeLimits(limits(1, 0.4, T0 + 5 * MIN));
    at(10);
    const { claude } = await service.getQuota(true);
    expect(claude).toMatchObject({ fiveHourRemaining: 100, weeklyRemaining: 60 });
    expect(claude.fiveHourResets).toBeUndefined();
  });

  it('drops data older than the stale bound and says why', async () => {
    const service = make();
    service.recordClaudeLimits(limits(0.25, 0.4));
    at(31);
    expect((await service.getQuota(true)).claude).toMatchObject({ ...none, error: UNAVAILABLE });
  });

  it('never invents values', async () => {
    claudeCli.mockRejectedValue(new Error('timed out'));
    expect((await make(file).getQuota(true)).claude).toMatchObject({ ...none, error: UNAVAILABLE });
    expect(fs.existsSync(file)).toBe(false);
  });

  it('reloads the persisted snapshot after a restart', async () => {
    make(file).recordClaudeLimits(limits(0.25, 0.4));
    at(10);
    const { claude } = await make(file).getQuota(true);
    expect(claude).toMatchObject({ fiveHourRemaining: 75, weeklyRemaining: 60 });
    expect(claude.updatedAt).toBe(new Date(T0).toISOString());
  });

  it.each(['{ nope', 'null', '{"fiveHour":{"remaining":"x","at":1}}'])(
    'ignores a corrupt cache file (%s)',
    async (content) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
      expect((await make(file).getQuota(true)).claude).toMatchObject(none);
    },
  );

  it('invalidate clears the data, the file and the backoff', async () => {
    const service = make(file);
    await service.getQuota(true);
    service.recordClaudeLimits(limits(0.25, 0.4));
    service.invalidate();
    expect(fs.existsSync(file)).toBe(false);
    expect((await service.getQuota(true)).claude).toMatchObject(none);
    expect(claudeCli).toHaveBeenCalledTimes(2);
  });

  it('lets the scheduler pick Claude on last known data', async () => {
    const service = make();
    service.recordClaudeLimits(limits(0.25, 0.4));
    at(10);
    const quota = await service.getQuota(true);
    const plan = evaluateQuotaPacedPlan(
      { kind: 'quota_paced', buckets: [{ bucket: 'claude' }], timezone: 'UTC' },
      quota,
      { nowMs: Date.now(), jitterMs: 0 },
    );
    expect(plan.candidates[0]).toMatchObject({ bucket: 'claude', eligible: true });
    expect(evaluateQuotaReady(quota, { kind: 'quota_ready', bucket: 'claude' }, Date.now()).ready).toBe(true);
  });
});
