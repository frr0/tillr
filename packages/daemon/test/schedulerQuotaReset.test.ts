import { describe, expect, it } from 'vitest';
import type { QuotaResponse } from '@tillr/shared';
import {
  computeNextQuotaPollMs,
  evaluateQuotaReady,
  FALLBACK_QUOTA_POLL_MS,
  MAX_QUOTA_POLL_MS,
  MIN_QUOTA_POLL_MS,
  parseResetTime,
  RESET_JITTER_MS,
} from '../src/scheduler/quotaReset.js';

describe('parseResetTime', () => {
  const nowMs = Date.parse('2026-12-14T10:00:00Z');

  it('parses relative durations', () => {
    expect(parseResetTime('in 2h 15m', nowMs)).toBe(nowMs + (2 * 60 + 15) * 60_000);
    expect(parseResetTime('45m', nowMs)).toBe(nowMs + 45 * 60_000);
    expect(parseResetTime('1d 3h', nowMs)).toBe(nowMs + (24 + 3) * 3_600_000);
    expect(parseResetTime('resets in 30s', nowMs)).toBe(nowMs + 30_000);
  });

  it('parses ISO and YYYY-MM-DD HH:mm[:ss] TZ strings and validates ranges', () => {
    expect(parseResetTime('2026-12-14T15:30:00Z', nowMs)).toBe(Date.parse('2026-12-14T15:30:00Z'));
    // 13:46 CET (UTC+1) => 12:46Z
    expect(parseResetTime('2026-12-14 13:46 CET', nowMs)).toBe(Date.parse('2026-12-14T12:46:00Z'));
    // Optional seconds honored
    expect(parseResetTime('2026-12-14 13:46:35 CET', nowMs)).toBe(Date.parse('2026-12-14T12:46:35Z'));
    // Out-of-range hour/minute rejected
    expect(parseResetTime('2026-12-14 25:00 CET', nowMs)).toBeNull();
    expect(parseResetTime('2026-12-14 12:99 CET', nowMs)).toBeNull();
    expect(parseResetTime('2026-12-14 12:30:75 CET', nowMs)).toBeNull();
  });

  it('parses month/day + time with optional IANA timezone', () => {
    // Dec 14, 2:20pm Europe/Rome (CET = UTC+1) => 13:20Z
    expect(parseResetTime('Dec 14, 2:20pm (Europe/Rome)', nowMs)).toBe(
      Date.parse('2026-12-14T13:20:00Z'),
    );
    // Dec 15, 4am Europe/Rome => 03:00Z
    expect(parseResetTime('Dec 15, 4am (Europe/Rome)', nowMs)).toBe(
      Date.parse('2026-12-15T03:00:00Z'),
    );
    // Month already past rolls to next year
    const rolled = parseResetTime('Mar 12 at 4pm (UTC)', nowMs);
    expect(rolled).toBe(Date.parse('2027-03-12T16:00:00Z'));
  });

  it('parses clock times with a 5-minute recent-past grace window before rolling to tomorrow', () => {
    expect(parseResetTime('3:00pm (UTC)', nowMs)).toBe(Date.parse('2026-12-14T15:00:00Z'));
    expect(parseResetTime('14:30 (UTC)', nowMs)).toBe(Date.parse('2026-12-14T14:30:00Z'));
    // Just passed (2 min ago) -> stays today so polling uses PAST_RESET_POLL_MS instead of +24h
    expect(parseResetTime('9:58am (UTC)', nowMs)).toBe(Date.parse('2026-12-14T09:58:00Z'));
    // Well past (1h ago) -> next day
    expect(parseResetTime('9:00am (UTC)', nowMs)).toBe(Date.parse('2026-12-15T09:00:00Z'));
  });

  it('returns null for empty or unparseable strings', () => {
    expect(parseResetTime(undefined, nowMs)).toBeNull();
    expect(parseResetTime('', nowMs)).toBeNull();
    expect(parseResetTime('soon', nowMs)).toBeNull();
    expect(parseResetTime('error 404m', nowMs)).toBeNull();
  });
});

describe('evaluateQuotaReady', () => {
  const nowMs = Date.parse('2026-12-14T10:00:00Z');
  const sampleQuota: QuotaResponse = {
    agy: {
      fiveHourRemaining: 20,
      weeklyRemaining: 60,
      fiveHourResets: 'in 25m',
      weeklyResets: 'in 2d',
      secondary: {
        label: 'Claude',
        fiveHourRemaining: 90,
        weeklyRemaining: 0,
        fiveHourResets: 'in 1h',
        weeklyResets: '2026-12-16T12:00:00Z',
      },
      updatedAt: '2026-12-14T10:00:00Z',
    },
    claude: {
      fiveHourRemaining: 85,
      weeklyRemaining: 40,
      fiveHourResets: '2026-12-14T11:00:00Z',
      weeklyResets: '2026-12-18T11:00:00Z',
      updatedAt: '2026-12-14T10:00:00Z',
    },
  };

  it('evaluates agy:gemini bucket thresholds and reports five-hour reset', () => {
    const notReady = evaluateQuotaReady(
      sampleQuota,
      { kind: 'quota_ready', bucket: 'agy:gemini', minFiveHourPct: 50 },
      nowMs,
    );
    expect(notReady.ready).toBe(false);
    expect(notReady.remainingFiveHourPct).toBe(20);
    expect(notReady.remainingWeeklyPct).toBe(60);
    expect(notReady.resetsAtMs).toBe(nowMs + 25 * 60_000);

    const ready = evaluateQuotaReady(
      sampleQuota,
      { kind: 'quota_ready', bucket: 'agy:gemini', minFiveHourPct: 20 },
      nowMs,
    );
    expect(ready.ready).toBe(true);
  });

  it('evaluates agy:claude secondary bucket and respects requireWeeklyAvailable', () => {
    const blocked = evaluateQuotaReady(
      sampleQuota,
      { kind: 'quota_ready', bucket: 'agy:claude', minFiveHourPct: 50, requireWeeklyAvailable: true },
      nowMs,
    );
    expect(blocked.ready).toBe(false);
    expect(blocked.note).toMatch(/weekly/i);
    expect(blocked.resetsAt).toBe('2026-12-16T12:00:00.000Z');

    const allowed = evaluateQuotaReady(
      sampleQuota,
      { kind: 'quota_ready', bucket: 'agy:claude', minFiveHourPct: 50, requireWeeklyAvailable: false },
      nowMs,
    );
    expect(allowed.ready).toBe(true);
  });

  it('evaluates claude bucket and handles unknown buckets', () => {
    const ready = evaluateQuotaReady(
      sampleQuota,
      { kind: 'quota_ready', bucket: 'claude', minFiveHourPct: 80 },
      nowMs,
    );
    expect(ready.ready).toBe(true);
    expect(ready.remainingFiveHourPct).toBe(85);
    expect(ready.resetsAt).toBe('2026-12-14T11:00:00.000Z');

    const unknown = evaluateQuotaReady(
      sampleQuota,
      { kind: 'quota_ready', bucket: 'unknown:bucket' },
      nowMs,
    );
    expect(unknown.ready).toBe(false);
    expect(unknown.found).toBe(false);
  });

  it('treats snap.error as not-ready even when stale lastGood percentages are present', () => {
    const erroredQuota: QuotaResponse = {
      ...sampleQuota,
      claude: {
        ...sampleQuota.claude,
        fiveHourRemaining: 100,
        weeklyRemaining: 100,
        error: 'CLI timed out',
      },
    };
    const res = evaluateQuotaReady(
      erroredQuota,
      { kind: 'quota_ready', bucket: 'claude', minFiveHourPct: 10 },
      nowMs,
    );
    expect(res.ready).toBe(false);
    expect(res.note).toMatch(/CLI timed out/);
  });
});

describe('computeNextQuotaPollMs', () => {
  const nowMs = Date.parse('2026-12-14T10:00:00Z');

  it('aligns polling to reset window plus jitter and clamps bounds', () => {
    const in20m = nowMs + 20 * 60_000;
    expect(
      computeNextQuotaPollMs({ ready: false, found: true, note: 'wait', resetsAtMs: in20m }, nowMs),
    ).toBe(20 * 60_000 + RESET_JITTER_MS);

    const in5s = nowMs + 5_000;
    expect(
      computeNextQuotaPollMs({ ready: false, found: true, note: 'wait', resetsAtMs: in5s }, nowMs),
    ).toBe(MIN_QUOTA_POLL_MS);

    const in5h = nowMs + 5 * 60 * 60_000;
    expect(
      computeNextQuotaPollMs({ ready: false, found: true, note: 'wait', resetsAtMs: in5h }, nowMs),
    ).toBe(MAX_QUOTA_POLL_MS);

    expect(computeNextQuotaPollMs({ ready: false, found: true, note: 'no reset' }, nowMs)).toBe(
      FALLBACK_QUOTA_POLL_MS,
    );
  });
});
