import { describe, expect, it } from 'vitest';
import type { QuotaPacedTimeWindow, QuotaPacedTrigger, QuotaResponse } from '@tillr/shared';
import {
  DEFAULT_EXPIRING_THRESHOLD_MS,
  DEFAULT_MAX_DURATION_MS,
  DEFAULT_MIN_DURATION_MS,
  DEFAULT_MIN_FIVE_HOUR_PCT,
  evaluateQuotaPacedPlan,
  isAgyBucket,
  parseTimeOfDayMinutes,
  resolveActiveTimeWindow,
} from '../src/scheduler/quotaPacing.js';
import {
  FALLBACK_QUOTA_POLL_MS,
  MAX_QUOTA_POLL_MS,
  MIN_QUOTA_POLL_MS,
  PAST_RESET_POLL_MS,
} from '../src/scheduler/quotaReset.js';

function makeQuota(overrides?: Partial<{
  gemini: Partial<QuotaResponse['agy']>;
  agyClaude: Partial<NonNullable<QuotaResponse['agy']['secondary']>> | null;
  claude: Partial<QuotaResponse['claude']>;
}>): QuotaResponse {
  const updatedAt = '2026-12-14T10:00:00Z';
  const secondary =
    overrides?.agyClaude === null
      ? undefined
      : {
          label: 'Claude',
          fiveHourRemaining: 70,
          weeklyRemaining: 60,
          fiveHourResets: 'in 3h',
          weeklyResets: 'in 4d',
          ...overrides?.agyClaude,
        };
  return {
    agy: {
      fiveHourRemaining: 80,
      weeklyRemaining: 60,
      fiveHourResets: 'in 3h',
      weeklyResets: 'in 4d',
      ...(secondary ? { secondary } : {}),
      updatedAt,
      ...overrides?.gemini,
    },
    claude: {
      fiveHourRemaining: 60,
      weeklyRemaining: 60,
      fiveHourResets: 'in 3h',
      weeklyResets: 'in 4d',
      updatedAt,
      ...overrides?.claude,
    },
  };
}

describe('parseTimeOfDayMinutes & isAgyBucket', () => {
  it('validates strict HH:MM 00:00-23:59 strings', () => {
    expect(parseTimeOfDayMinutes('00:00')).toBe(0);
    expect(parseTimeOfDayMinutes('09:30')).toBe(570);
    expect(parseTimeOfDayMinutes('23:59')).toBe(1439);
    expect(parseTimeOfDayMinutes('24:00')).toBeNull();
    expect(parseTimeOfDayMinutes('9:30')).toBeNull();
    expect(parseTimeOfDayMinutes('12:60')).toBeNull();
    expect(parseTimeOfDayMinutes('bad')).toBeNull();
  });

  it('identifies agy buckets', () => {
    expect(isAgyBucket('agy:gemini')).toBe(true);
    expect(isAgyBucket('agy:claude')).toBe(true);
    expect(isAgyBucket('claude')).toBe(false);
  });
});

describe('resolveActiveTimeWindow', () => {
  const dayNightWindows: QuotaPacedTimeWindow[] = [
    {
      name: 'daytime',
      startTime: '09:00',
      endTime: '20:00',
      minFiveHourPct: 50,
      allowRun: false,
    },
    {
      name: 'night',
      startTime: '20:00',
      endTime: '09:00',
      minFiveHourPct: 10,
      allowRun: true,
    },
  ];

  it('returns empty object when no windows are defined', () => {
    expect(resolveActiveTimeWindow(undefined, 'Europe/Rome', Date.parse('2026-12-14T10:00:00Z'))).toEqual({});
    expect(resolveActiveTimeWindow([], 'Europe/Rome', Date.parse('2026-12-14T10:00:00Z'))).toEqual({});
  });

  it('resolves daytime vs overnight wrap-around windows in Europe/Rome (winter CET = UTC+1)', () => {
    // 10:00 UTC = 11:00 CET -> daytime, ends at 20:00 CET = 19:00 UTC
    const daytime = resolveActiveTimeWindow(
      dayNightWindows,
      'Europe/Rome',
      Date.parse('2026-12-14T10:00:00Z'),
    );
    expect(daytime.activeWindow?.name).toBe('daytime');
    expect(daytime.nextWindow?.name).toBe('night');
    expect(daytime.nextTransitionMs).toBe(Date.parse('2026-12-14T19:00:00Z'));

    // 23:30 UTC = 00:30 CET next day -> still in overnight window, ends at 09:00 CET = 08:00 UTC
    const overnight = resolveActiveTimeWindow(
      dayNightWindows,
      'Europe/Rome',
      Date.parse('2026-12-14T23:30:00Z'),
    );
    expect(overnight.activeWindow?.name).toBe('night');
    expect(overnight.nextWindow?.name).toBe('daytime');
    expect(overnight.nextTransitionMs).toBe(Date.parse('2026-12-15T08:00:00Z'));
  });

  it('checks previous local weekday for overnight windows after midnight', () => {
    const fridayNight: QuotaPacedTimeWindow[] = [
      {
        name: 'fri-night',
        days: [5], // Friday
        startTime: '22:00',
        endTime: '06:00',
        minFiveHourPct: 10,
      },
    ];
    // Saturday 2026-12-19 02:00 UTC (02:00 UTC = Saturday after Friday night) -> matches prevDay=5
    const satEarly = resolveActiveTimeWindow(
      fridayNight,
      'UTC',
      Date.parse('2026-12-19T02:00:00Z'),
    );
    expect(satEarly.activeWindow?.name).toBe('fri-night');
    expect(satEarly.nextTransitionMs).toBe(Date.parse('2026-12-19T06:00:00Z'));
    expect(satEarly.nextWindow).toBeUndefined();

    // Sunday 2026-12-20 02:00 UTC -> prevDay=6 (Saturday), should NOT match
    const sunEarly = resolveActiveTimeWindow(
      fridayNight,
      'UTC',
      Date.parse('2026-12-20T02:00:00Z'),
    );
    expect(sunEarly.activeWindow).toBeUndefined();
    // Next Friday 2026-12-25 22:00 UTC (5 days ahead, within 8-day scan horizon)
    expect(sunEarly.nextWindow?.name).toBe('fri-night');
    expect(sunEarly.nextTransitionMs).toBe(Date.parse('2026-12-25T22:00:00Z'));
  });

  it('handles Europe/Rome spring-forward DST transition on 2026-03-29', () => {
    // Clocks spring forward from 02:00 CET to 03:00 CEST at 2026-03-29T01:00:00Z.
    const windows: QuotaPacedTimeWindow[] = [
      { name: 'early', startTime: '02:00', endTime: '09:00', minFiveHourPct: 10 },
    ];
    const before = resolveActiveTimeWindow(
      windows,
      'Europe/Rome',
      Date.parse('2026-03-29T00:30:00Z'), // 01:30 CET
    );
    expect(before.activeWindow).toBeUndefined();
    expect(before.nextWindow?.name).toBe('early');
    // 02:00 local jumps straight to 03:00 CEST = 01:00 UTC
    expect(before.nextTransitionMs).toBe(Date.parse('2026-03-29T01:00:00Z'));

    // Inside window after jump: 09:00 CEST = 07:00 UTC
    const during = resolveActiveTimeWindow(
      windows,
      'Europe/Rome',
      Date.parse('2026-03-29T01:30:00Z'), // 03:30 CEST
    );
    expect(during.activeWindow?.name).toBe('early');
    expect(during.nextTransitionMs).toBe(Date.parse('2026-03-29T07:00:00Z'));
  });

  it('handles Europe/Rome fall-back DST transition on 2026-10-25 without spurious exit', () => {
    // Clocks fall back from 03:00 CEST to 02:00 CET at 2026-10-25T01:00:00Z.
    const windows: QuotaPacedTimeWindow[] = [
      { name: 'overnight', startTime: '02:00', endTime: '09:00', minFiveHourPct: 10 },
    ];
    const before = resolveActiveTimeWindow(
      windows,
      'Europe/Rome',
      Date.parse('2026-10-24T23:30:00Z'), // 01:30 CEST
    );
    expect(before.activeWindow).toBeUndefined();
    // First 02:00 (CEST) = 00:00 UTC
    expect(before.nextTransitionMs).toBe(Date.parse('2026-10-25T00:00:00Z'));

    // 00:30 UTC (02:30 CEST) stays active through repeated 02:xx hour until 09:00 CET = 08:00 UTC
    const during = resolveActiveTimeWindow(
      windows,
      'Europe/Rome',
      Date.parse('2026-10-25T00:30:00Z'),
    );
    expect(during.activeWindow?.name).toBe('overnight');
    expect(during.nextTransitionMs).toBe(Date.parse('2026-10-25T08:00:00Z'));
  });

  it('finds <30m windows inside DST spring-forward and fall-back hours without skipping', () => {
    // Spring-forward: 01:50 CET (00:50Z) + 30m = 03:20 CEST (01:20Z), skipping over 03:05-03:15 CEST
    const springMicro: QuotaPacedTimeWindow[] = [
      { name: 'spring-micro', startTime: '03:05', endTime: '03:15', minFiveHourPct: 10 },
    ];
    const spring = resolveActiveTimeWindow(
      springMicro,
      'Europe/Rome',
      Date.parse('2026-03-29T00:50:00Z'),
    );
    expect(spring.activeWindow).toBeUndefined();
    expect(spring.nextWindow?.name).toBe('spring-micro');
    expect(spring.nextTransitionMs).toBe(Date.parse('2026-03-29T01:05:00Z'));

    // Fall-back: 02:50 CEST (00:50Z) + 30m = 02:20 CET (01:20Z), jumping over 02:05-02:15 CET
    const fallMicro: QuotaPacedTimeWindow[] = [
      { name: 'fall-micro', startTime: '02:05', endTime: '02:15', minFiveHourPct: 10 },
    ];
    const fall = resolveActiveTimeWindow(
      fallMicro,
      'Europe/Rome',
      Date.parse('2026-10-25T00:50:00Z'),
    );
    expect(fall.activeWindow).toBeUndefined();
    expect(fall.nextWindow?.name).toBe('fall-micro');
    expect(fall.nextTransitionMs).toBe(Date.parse('2026-10-25T01:05:00Z'));
  });

  it('treats startTime === endTime as a full 24h window on matching days', () => {
    const allDayWeekday: QuotaPacedTimeWindow[] = [
      { name: 'mon-all-day', days: [1], startTime: '08:00', endTime: '08:00', minFiveHourPct: 20 },
    ];
    // 2026-12-14 is Monday
    const mon = resolveActiveTimeWindow(allDayWeekday, 'UTC', Date.parse('2026-12-14T15:00:00Z'));
    expect(mon.activeWindow?.name).toBe('mon-all-day');
    expect(mon.nextWindow).toBeUndefined();
    expect(mon.nextTransitionMs).toBe(Date.parse('2026-12-15T00:00:00Z'));
  });
});

describe('evaluateQuotaPacedPlan', () => {
  const nowMs = Date.parse('2026-12-14T10:00:00Z');
  const jitterMs = 15_000;

  it('selects highest-scoring bucket with priority weighting, ignores disabled and errored buckets', () => {
    const trigger: QuotaPacedTrigger = {
      kind: 'quota_paced',
      buckets: [
        { bucket: 'agy:gemini', model: 'gemini-pro', effort: 'high', priority: 1 },
        { bucket: 'agy:claude', model: 'claude-sonnet', priority: 3 },
        { bucket: 'claude', enabled: false },
      ],
    };
    const quota = makeQuota({
      gemini: { fiveHourRemaining: 90, weeklyRemaining: 60 },
      agyClaude: { fiveHourRemaining: 50, weeklyRemaining: 60 },
      claude: { fiveHourRemaining: 100, weeklyRemaining: 100 },
    });

    const res = evaluateQuotaPacedPlan(trigger, quota, { nowMs, jitterMs });
    expect(res.shouldRun).toBe(true);
    expect(res.selectedBucket).toBe('agy:claude');
    expect(res.selectedModel).toBe('claude-sonnet');
    expect(res.reserveFloorFiveHourPct).toBe(DEFAULT_MIN_FIVE_HOUR_PCT);
    expect(res.computedMaxDurationMs).toBe(DEFAULT_MAX_DURATION_MS);

    const claudeCand = res.candidates.find((c) => c.bucket === 'claude');
    expect(claudeCand?.eligible).toBe(false);
    expect(claudeCand?.reason).toMatch(/disabled/i);
  });

  it('handles null quota, missing secondary bucket, and partial provider errors gracefully', () => {
    const trigger: QuotaPacedTrigger = {
      kind: 'quota_paced',
      buckets: [{ bucket: 'agy:gemini' }, { bucket: 'agy:claude' }, { bucket: 'claude' }],
    };

    const nullRes = evaluateQuotaPacedPlan(trigger, null, { nowMs, jitterMs });
    expect(nullRes.shouldRun).toBe(false);
    expect(nullRes.nextWakeupReason).toBe('poll_fallback');
    expect(nullRes.nextWakeupAt).toBe(new Date(nowMs + FALLBACK_QUOTA_POLL_MS).toISOString());

    const partialQuota = makeQuota({
      gemini: { error: 'CLI timeout' },
      agyClaude: null,
      claude: { fiveHourRemaining: 55, weeklyRemaining: 70 },
    });
    const partialRes = evaluateQuotaPacedPlan(trigger, partialQuota, { nowMs, jitterMs });
    expect(partialRes.shouldRun).toBe(true);
    expect(partialRes.selectedBucket).toBe('claude');
    expect(partialRes.candidates.find((c) => c.bucket === 'agy:gemini')?.eligible).toBe(false);
    expect(partialRes.candidates.find((c) => c.bucket === 'agy:claude')?.eligible).toBe(false);
  });

  it('enforces single-concurrency per bucket, agy cross-bucket lock, and global limit', () => {
    const trigger: QuotaPacedTrigger = {
      kind: 'quota_paced',
      maxConcurrentGlobal: 2,
      buckets: [{ bucket: 'agy:gemini' }, { bucket: 'agy:claude' }, { bucket: 'claude' }],
    };
    const quota = makeQuota({
      gemini: { fiveHourRemaining: 95 },
      agyClaude: { fiveHourRemaining: 90 },
      claude: { fiveHourRemaining: 40 },
    });

    // Global cap blocks everything immediately
    const globalBlocked = evaluateQuotaPacedPlan(trigger, quota, {
      nowMs,
      globalActiveRuns: 2,
      jitterMs,
    });
    expect(globalBlocked.shouldRun).toBe(false);
    expect(globalBlocked.nextWakeupReason).toBe('concurrency_wait');

    // agyBusy blocks both agy:gemini and agy:claude, leaves claude eligible
    const agyLocked = evaluateQuotaPacedPlan(trigger, quota, {
      nowMs,
      agyBusy: true,
      globalActiveRuns: 1,
      jitterMs,
    });
    expect(agyLocked.shouldRun).toBe(true);
    expect(agyLocked.selectedBucket).toBe('claude');
    expect(agyLocked.candidates.find((c) => c.bucket === 'agy:gemini')?.eligible).toBe(false);
    expect(agyLocked.candidates.find((c) => c.bucket === 'agy:claude')?.eligible).toBe(false);

    // busyBuckets blocks only the specified bucket
    const oneBusy = evaluateQuotaPacedPlan(trigger, quota, {
      nowMs,
      busyBuckets: new Set(['agy:gemini']),
      jitterMs,
    });
    expect(oneBusy.shouldRun).toBe(true);
    expect(oneBusy.selectedBucket).toBe('agy:claude');
  });

  it('paces weekly budget: conserves behind-pace buckets and boosts expiring weekly surplus', () => {
    const trigger: QuotaPacedTrigger = {
      kind: 'quota_paced',
      buckets: [{ bucket: 'agy:gemini' }, { bucket: 'claude' }],
    };
    // gemini: 10% weekly left with 5 days left -> ratio ~0.14 (< 0.35 stop) => ineligible
    // claude: 20% weekly left with 6h left -> expiring weekly boost
    const quota = makeQuota({
      gemini: { fiveHourRemaining: 95, weeklyRemaining: 10, weeklyResets: 'in 5d' },
      claude: { fiveHourRemaining: 60, weeklyRemaining: 20, weeklyResets: 'in 6h' },
    });
    const res = evaluateQuotaPacedPlan(trigger, quota, { nowMs, jitterMs });
    expect(res.shouldRun).toBe(true);
    expect(res.selectedBucket).toBe('claude');
    const geminiCand = res.candidates.find((c) => c.bucket === 'agy:gemini');
    expect(geminiCand?.eligible).toBe(false);
    expect(geminiCand?.weeklyPaceRatio).toBeLessThan(0.35);

    // Compare throttled vs healthy weekly pace
    const throttledQuota = makeQuota({
      gemini: { fiveHourRemaining: 70, weeklyRemaining: 30, weeklyResets: 'in 4d' }, // ratio ~0.525 (< 0.85)
      claude: { fiveHourRemaining: 70, weeklyRemaining: 80, weeklyResets: 'in 4d' }, // ratio ~1.4
    });
    const throttledRes = evaluateQuotaPacedPlan(trigger, throttledQuota, { nowMs, jitterMs });
    expect(throttledRes.shouldRun).toBe(true);
    expect(throttledRes.selectedBucket).toBe('claude');
    const gScore = throttledRes.candidates.find((c) => c.bucket === 'agy:gemini')?.score ?? 0;
    const cScore = throttledRes.candidates.find((c) => c.bucket === 'claude')?.score ?? 0;
    expect(cScore).toBeGreaterThan(gScore);

    // Weekly boost: claude with 25% weekly left resetting in 6h beats gemini with equal 5h quota & 4d weekly
    const weeklyBoostQuota = makeQuota({
      gemini: { fiveHourRemaining: 60, weeklyRemaining: 60, weeklyResets: 'in 4d' },
      claude: { fiveHourRemaining: 60, weeklyRemaining: 25, weeklyResets: 'in 6h' },
    });
    const boostRes = evaluateQuotaPacedPlan(trigger, weeklyBoostQuota, { nowMs, jitterMs });
    expect(boostRes.selectedBucket).toBe('claude');
  });

  it('handles 5h expiring surplus in normal and paused daytime windows', () => {
    const quota = makeQuota({
      gemini: { fiveHourRemaining: 20, weeklyRemaining: 60, fiveHourResets: 'in 25m', weeklyResets: 'in 4d' },
    });

    // Paused window with allowExpiringSurplus: true -> overrides pause & caps duration to 25m
    const allowTrigger: QuotaPacedTrigger = {
      kind: 'quota_paced',
      buckets: [{ bucket: 'agy:gemini' }],
      timezone: 'UTC',
      windows: [
        {
          name: 'work',
          startTime: '09:00',
          endTime: '17:00',
          minFiveHourPct: 50,
          allowRun: false,
          allowExpiringSurplus: true,
          expiringThresholdMs: DEFAULT_EXPIRING_THRESHOLD_MS,
        },
      ],
    };
    const allowed = evaluateQuotaPacedPlan(allowTrigger, quota, { nowMs, jitterMs });
    expect(allowed.shouldRun).toBe(true);
    expect(allowed.selectedBucket).toBe('agy:gemini');
    expect(allowed.activeWindowName).toBe('work');
    expect(allowed.computedMaxDurationMs).toBe(25 * 60_000);
    expect(allowed.candidates[0]?.expiringSurplus).toBe(true);

    // Paused window with allowExpiringSurplus: false -> blocked until window end (clamped to 1h max)
    const blockTrigger: QuotaPacedTrigger = {
      ...allowTrigger,
      windows: [{ ...allowTrigger.windows![0], allowExpiringSurplus: false }],
    };
    const blocked = evaluateQuotaPacedPlan(blockTrigger, quota, { nowMs, jitterMs });
    expect(blocked.shouldRun).toBe(false);
    expect(blocked.nextWakeupReason).toBe('window_transition');
    expect(blocked.nextWakeupAt).toBe(new Date(nowMs + MAX_QUOTA_POLL_MS).toISOString());
  });

  it('clamps computedMaxDurationMs and defers when paused window starts in < minDurationMs', () => {
    const quota = makeQuota({
      gemini: { fiveHourRemaining: 80, weeklyRemaining: 60, fiveHourResets: 'in 3h', weeklyResets: 'in 4d' },
    });

    // 20m before paused window -> cap duration to 20m
    const capTrigger: QuotaPacedTrigger = {
      kind: 'quota_paced',
      buckets: [{ bucket: 'agy:gemini' }],
      timezone: 'UTC',
      minDurationMs: 10 * 60_000,
      maxDurationMs: 45 * 60_000,
      windows: [
        { name: 'open', startTime: '08:00', endTime: '10:20', minFiveHourPct: 10, maxDurationMs: 35 * 60_000 },
        { name: 'paused', startTime: '10:20', endTime: '18:00', minFiveHourPct: 50, allowRun: false },
      ],
    };
    const capped = evaluateQuotaPacedPlan(capTrigger, quota, { nowMs, jitterMs });
    expect(capped.shouldRun).toBe(true);
    expect(capped.computedMaxDurationMs).toBe(20 * 60_000);

    // 5m before paused window (< 10m minDurationMs) -> defer to transition
    const deferTrigger: QuotaPacedTrigger = {
      ...capTrigger,
      windows: [
        { name: 'open', startTime: '08:00', endTime: '10:05', minFiveHourPct: 10 },
        { name: 'paused', startTime: '10:05', endTime: '18:00', minFiveHourPct: 50, allowRun: false },
      ],
    };
    const deferred = evaluateQuotaPacedPlan(deferTrigger, quota, { nowMs, jitterMs });
    expect(deferred.shouldRun).toBe(false);
    expect(deferred.nextWakeupReason).toBe('window_transition');
    expect(deferred.nextWakeupAt).toBe('2026-12-14T10:05:00.000Z');

    // Window maxDurationMs caps below trigger maxDurationMs
    const winCapTrigger: QuotaPacedTrigger = {
      kind: 'quota_paced',
      buckets: [{ bucket: 'agy:gemini' }],
      timezone: 'UTC',
      minDurationMs: DEFAULT_MIN_DURATION_MS,
      maxDurationMs: 45 * 60_000,
      windows: [{ name: 'short', startTime: '08:00', endTime: '18:00', minFiveHourPct: 10, maxDurationMs: 18 * 60_000 }],
    };
    expect(evaluateQuotaPacedPlan(winCapTrigger, quota, { nowMs, jitterMs }).computedMaxDurationMs).toBe(
      18 * 60_000,
    );
  });

  it('aligns nextWakeupAt to earliest quota reset + jitter and clamps bounds', () => {
    const trigger: QuotaPacedTrigger = {
      kind: 'quota_paced',
      buckets: [{ bucket: 'agy:gemini' }, { bucket: 'claude' }],
    };
    const quota = makeQuota({
      gemini: { fiveHourRemaining: 5, weeklyRemaining: 60, fiveHourResets: 'in 20m' },
      claude: { fiveHourRemaining: 5, weeklyRemaining: 60, fiveHourResets: 'in 50m' },
    });
    const res = evaluateQuotaPacedPlan(trigger, quota, { nowMs, jitterMs });
    expect(res.shouldRun).toBe(false);
    expect(res.nextWakeupReason).toBe('quota_reset');
    expect(res.nextWakeupAt).toBe(new Date(nowMs + 20 * 60_000 + jitterMs).toISOString());

    // Very soon reset clamps to MIN_QUOTA_POLL_MS
    const soonQuota = makeQuota({
      gemini: { fiveHourRemaining: 5, weeklyRemaining: 60, fiveHourResets: 'in 5s' },
      claude: { fiveHourRemaining: 5, weeklyRemaining: 60, fiveHourResets: 'in 50m' },
    });
    const soonRes = evaluateQuotaPacedPlan(trigger, soonQuota, { nowMs, jitterMs });
    expect(soonRes.nextWakeupAt).toBe(new Date(nowMs + MIN_QUOTA_POLL_MS).toISOString());
  });

  it('rejects 0% 5h quota even when minFiveHourPct is 0', () => {
    const trigger: QuotaPacedTrigger = {
      kind: 'quota_paced',
      buckets: [{ bucket: 'agy:gemini' }],
      timezone: 'UTC',
      windows: [{ name: 'open', startTime: '00:00', endTime: '23:59', minFiveHourPct: 0 }],
    };
    const quota = makeQuota({
      gemini: { fiveHourRemaining: 0, weeklyRemaining: 80, fiveHourResets: 'in 30m' },
    });
    const res = evaluateQuotaPacedPlan(trigger, quota, { nowMs, jitterMs });
    expect(res.shouldRun).toBe(false);
    expect(res.candidates[0]?.eligible).toBe(false);
    expect(res.candidates[0]?.reason).toMatch(/exhausted/i);
    expect(res.nextWakeupReason).toBe('quota_reset');
    expect(res.nextWakeupAt).toBe(new Date(nowMs + 30 * 60_000 + jitterMs).toISOString());
  });

  it('does not let sub-2m expiring surplus beat a healthy eligible runner-up', () => {
    const trigger: QuotaPacedTrigger = {
      kind: 'quota_paced',
      buckets: [{ bucket: 'agy:gemini' }, { bucket: 'claude' }],
      timezone: 'UTC',
      windows: [
        {
          name: 'high-floor',
          startTime: '09:00',
          endTime: '17:00',
          minFiveHourPct: 30,
          allowRun: true,
          allowExpiringSurplus: true,
          expiringThresholdMs: DEFAULT_EXPIRING_THRESHOLD_MS,
        },
      ],
    };
    const quota = makeQuota({
      gemini: { fiveHourRemaining: 20, weeklyRemaining: 80, fiveHourResets: 'in 90s' },
      claude: { fiveHourRemaining: 45, weeklyRemaining: 80, fiveHourResets: 'in 4h' },
    });
    const res = evaluateQuotaPacedPlan(trigger, quota, { nowMs, jitterMs });
    expect(res.shouldRun).toBe(true);
    expect(res.selectedBucket).toBe('claude');
    expect(res.candidates.find((c) => c.bucket === 'agy:gemini')?.eligible).toBe(false);
  });

  it('isolates allowExpiringSurplus: false from weekly-pace bypass and surplus bonus, and never makes paused windows more permissive than open windows', () => {
    const noSurplusTrigger: QuotaPacedTrigger = {
      kind: 'quota_paced',
      buckets: [{ bucket: 'agy:gemini' }],
      timezone: 'UTC',
      windows: [
        {
          name: 'no-surplus',
          startTime: '09:00',
          endTime: '17:00',
          minFiveHourPct: 15,
          allowRun: true,
          allowExpiringSurplus: false,
          expiringThresholdMs: DEFAULT_EXPIRING_THRESHOLD_MS,
        },
      ],
    };
    // Behind weekly pace (ratio ~0.14 < 0.35): must NOT be bypassed by 5h reset in 20m
    const behindQuota = makeQuota({
      gemini: {
        fiveHourRemaining: 50,
        weeklyRemaining: 10,
        fiveHourResets: 'in 20m',
        weeklyResets: 'in 5d',
      },
    });
    const behindRes = evaluateQuotaPacedPlan(noSurplusTrigger, behindQuota, { nowMs, jitterMs });
    expect(behindRes.shouldRun).toBe(false);
    expect(behindRes.candidates[0]?.expiringSurplus).toBe(false);

    // Healthy weekly pace: no surplusBonus awarded and headroom still subtracts reserveFloor
    const healthyQuota = makeQuota({
      gemini: {
        fiveHourRemaining: 35,
        weeklyRemaining: 80,
        fiveHourResets: 'in 20m',
        weeklyResets: 'in 4d',
      },
    });
    const healthyRes = evaluateQuotaPacedPlan(noSurplusTrigger, healthyQuota, { nowMs, jitterMs });
    expect(healthyRes.shouldRun).toBe(true);
    expect(healthyRes.candidates[0]?.expiringSurplus).toBe(false);
    expect(healthyRes.candidates[0]?.score).toBe(20); // 35 - 15 reserve floor, zero surplus bonus

    // 8% remaining with reserveFloor=15 must be rejected in BOTH open and paused windows
    const lowSurplusQuota = makeQuota({
      gemini: { fiveHourRemaining: 8, weeklyRemaining: 80, fiveHourResets: 'in 20m' },
    });
    const openLow = evaluateQuotaPacedPlan(
      {
        kind: 'quota_paced',
        buckets: [{ bucket: 'agy:gemini' }],
        timezone: 'UTC',
        windows: [{ name: 'open', startTime: '09:00', endTime: '17:00', minFiveHourPct: 15, allowRun: true, allowExpiringSurplus: true }],
      },
      lowSurplusQuota,
      { nowMs, jitterMs },
    );
    const pausedLow = evaluateQuotaPacedPlan(
      {
        kind: 'quota_paced',
        buckets: [{ bucket: 'agy:gemini' }],
        timezone: 'UTC',
        windows: [{ name: 'paused', startTime: '09:00', endTime: '17:00', minFiveHourPct: 15, allowRun: false, allowExpiringSurplus: true }],
      },
      lowSurplusQuota,
      { nowMs, jitterMs },
    );
    expect(openLow.shouldRun).toBe(false);
    expect(pausedLow.shouldRun).toBe(false);
  });

  it('still clamps/defers a normal eligible bucket near 5h reset before a paused window', () => {
    const quota = makeQuota({
      gemini: { fiveHourRemaining: 60, weeklyRemaining: 80, fiveHourResets: 'in 30m' },
    });
    const trigger: QuotaPacedTrigger = {
      kind: 'quota_paced',
      buckets: [{ bucket: 'agy:gemini' }],
      timezone: 'UTC',
      minDurationMs: 10 * 60_000,
      maxDurationMs: 45 * 60_000,
      windows: [
        { name: 'open', startTime: '08:00', endTime: '10:15', minFiveHourPct: 15 },
        { name: 'paused', startTime: '10:15', endTime: '18:00', minFiveHourPct: 50, allowRun: false, allowExpiringSurplus: false },
      ],
    };
    const res = evaluateQuotaPacedPlan(trigger, quota, { nowMs, jitterMs });
    expect(res.shouldRun).toBe(true);
    expect(res.computedMaxDurationMs).toBe(15 * 60_000);

    // 5m before paused window (< 10m minDurationMs): defers even though 5h resets in 30m
    const deferRes = evaluateQuotaPacedPlan(
      {
        ...trigger,
        windows: [
          { name: 'open', startTime: '08:00', endTime: '10:05', minFiveHourPct: 15 },
          { name: 'paused', startTime: '10:05', endTime: '18:00', minFiveHourPct: 50, allowRun: false, allowExpiringSurplus: false },
        ],
      },
      quota,
      { nowMs, jitterMs },
    );
    expect(deferRes.shouldRun).toBe(false);
    expect(deferRes.nextWakeupReason).toBe('window_transition');
  });

  it('prefers concurrency_wait over a distant quota reset, schedules expiring-surplus start wakeup, and polls 60s on past reset', () => {
    // 1. Busy bucket (60s) beats quota-blocked bucket resetting in 4h
    const busyTrigger: QuotaPacedTrigger = {
      kind: 'quota_paced',
      buckets: [{ bucket: 'agy:gemini' }, { bucket: 'claude' }],
    };
    const busyQuota = makeQuota({
      gemini: { fiveHourRemaining: 80 },
      claude: { fiveHourRemaining: 5, fiveHourResets: 'in 4h' },
    });
    const busyRes = evaluateQuotaPacedPlan(busyTrigger, busyQuota, {
      nowMs,
      busyBuckets: new Set(['agy:gemini']),
      jitterMs,
    });
    expect(busyRes.shouldRun).toBe(false);
    expect(busyRes.nextWakeupReason).toBe('concurrency_wait');
    expect(busyRes.nextWakeupAt).toBe(new Date(nowMs + 60_000).toISOString());

    // 2. Paused window with allowExpiringSurplus: true wakes when expiring-surplus window opens (90m - 60m = 30m)
    const surplusWakeTrigger: QuotaPacedTrigger = {
      kind: 'quota_paced',
      buckets: [{ bucket: 'agy:gemini' }],
      timezone: 'UTC',
      windows: [
        {
          name: 'work',
          startTime: '09:00',
          endTime: '17:00',
          minFiveHourPct: 50,
          allowRun: false,
          allowExpiringSurplus: true,
          expiringThresholdMs: 60 * 60_000,
        },
      ],
    };
    const surplusWakeQuota = makeQuota({
      gemini: { fiveHourRemaining: 25, fiveHourResets: 'in 90m' },
    });
    const surplusWakeRes = evaluateQuotaPacedPlan(surplusWakeTrigger, surplusWakeQuota, { nowMs, jitterMs });
    expect(surplusWakeRes.shouldRun).toBe(false);
    expect(surplusWakeRes.nextWakeupReason).toBe('quota_reset');
    expect(surplusWakeRes.nextWakeupAt).toBe(new Date(nowMs + 30 * 60_000).toISOString());

    // 3. Past reset timestamp wakes in PAST_RESET_POLL_MS (60s) instead of 10m fallback
    const pastTrigger: QuotaPacedTrigger = {
      kind: 'quota_paced',
      buckets: [{ bucket: 'agy:gemini' }],
    };
    const pastQuota = makeQuota({
      gemini: { fiveHourRemaining: 5, fiveHourResets: '2026-12-14T09:58:00Z' },
    });
    const pastRes = evaluateQuotaPacedPlan(pastTrigger, pastQuota, { nowMs, jitterMs });
    expect(pastRes.shouldRun).toBe(false);
    expect(pastRes.nextWakeupReason).toBe('quota_reset');
    expect(pastRes.nextWakeupAt).toBe(new Date(nowMs + PAST_RESET_POLL_MS).toISOString());
  });
});
