import { describe, it, expect } from 'vitest';
import { parseAgyUsage, parseAgyUsageJson, parseClaudeUsage, QuotaService } from '../src/quota.js';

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
