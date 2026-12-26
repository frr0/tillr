import { describe, expect, it } from 'vitest';
import { getNextCronDate, parseCronExpression, validateCronExpression } from '../src/scheduler/cron.js';

describe('cron parser & validator', () => {
  it('validates standard 5-field expressions', () => {
    expect(validateCronExpression('* * * * *')).toBeNull();
    expect(validateCronExpression('*/15 9-17 * * 1-5')).toBeNull();
    expect(validateCronExpression('0 8,12,18 1,15 * 0')).toBeNull();
    expect(validateCronExpression('30 23 * * 7')).toBeNull();
    expect(validateCronExpression('10-50/10 * * * 5-7')).toBeNull();
    expect(validateCronExpression('0 9 * * 1-5', 'Europe/Rome')).toBeNull();
  });

  it('normalizes Sunday 7 and range 5-7 to include 0', () => {
    const single = parseCronExpression('0 9 * * 7');
    expect(single.dayOfWeek.values.has(0)).toBe(true);
    expect(single.dayOfWeek.values.has(7)).toBe(false);

    const range = parseCronExpression('0 9 * * 5-7');
    expect([...range.dayOfWeek.values].sort()).toEqual([0, 5, 6]);
  });

  it('rejects invalid expressions and timezones with clear errors', () => {
    expect(validateCronExpression('')).toMatch(/empty/i);
    expect(validateCronExpression('* * * *')).toMatch(/expected 5 fields/i);
    expect(validateCronExpression('* * * * * *')).toMatch(/expected 5 fields/i);
    expect(validateCronExpression('60 * * * *')).toMatch(/out of bounds/i);
    expect(validateCronExpression('* 24 * * *')).toMatch(/out of bounds/i);
    expect(validateCronExpression('* * 0 * *')).toMatch(/out of bounds/i);
    expect(validateCronExpression('* * * 13 *')).toMatch(/out of bounds/i);
    expect(validateCronExpression('* * * * 8')).toMatch(/out of bounds/i);
    expect(validateCronExpression('*/0 * * * *')).toMatch(/step must be >= 1/i);
    expect(validateCronExpression('20-10 * * * *')).toMatch(/start exceeds end/i);
    expect(validateCronExpression('0 9 * * MON')).toMatch(/invalid/i);
    expect(validateCronExpression('0 9 * * *', 'Mars/Phobos')).toMatch(/timezone/i);
  });
});

describe('getNextCronDate', () => {
  it('computes the next whole minute strictly after fromDate', () => {
    const from = new Date(2026, 5, 10, 14, 30, 45, 500);
    const next = getNextCronDate('* * * * *', from);
    expect(next.getFullYear()).toBe(2026);
    expect(next.getMonth()).toBe(5);
    expect(next.getDate()).toBe(10);
    expect(next.getHours()).toBe(14);
    expect(next.getMinutes()).toBe(31);
    expect(next.getSeconds()).toBe(0);
    expect(next.getMilliseconds()).toBe(0);
  });

  it('handles step and range expressions', () => {
    const from = new Date(2026, 5, 10, 10, 16, 0, 0);
    const next = getNextCronDate('*/15 9-17 * * *', from);
    expect(next.getHours()).toBe(10);
    expect(next.getMinutes()).toBe(30);

    const afterWork = new Date(2026, 5, 10, 17, 50, 0, 0);
    const nextDay = getNextCronDate('0 9-17 * * *', afterWork);
    expect(nextDay.getDate()).toBe(11);
    expect(nextDay.getHours()).toBe(9);
    expect(nextDay.getMinutes()).toBe(0);
  });

  it('uses standard Vixie OR semantics when both DOM and DOW are restricted', () => {
    // 2026-06-10 is a Wednesday. Next Friday is June 12; 15th is Monday.
    const from = new Date(2026, 5, 10, 10, 0, 0, 0);
    const next = getNextCronDate('0 9 15 * 5', from);
    expect(next.getMonth()).toBe(5);
    expect(next.getDate()).toBe(12); // Friday comes before the 15th.
    expect(next.getHours()).toBe(9);

    // After June 12 09:00, the next match is June 15 (DOM match).
    const next2 = getNextCronDate('0 9 15 * 5', next);
    expect(next2.getDate()).toBe(15);
    expect(next2.getHours()).toBe(9);
  });

  it('supports Sunday as 7', () => {
    // 2026-06-10 is Wednesday -> Sunday is June 14.
    const from = new Date(2026, 5, 10, 10, 0, 0, 0);
    const next = getNextCronDate('30 8 * * 7', from);
    expect(next.getDate()).toBe(14);
    expect(next.getDay()).toBe(0);
    expect(next.getHours()).toBe(8);
    expect(next.getMinutes()).toBe(30);
  });

  it('supports explicit IANA timezones (including UTC)', () => {
    const from = new Date('2026-12-14T12:00:00Z');
    // 14:30 in Europe/Rome (CET = UTC+1 in December) => 13:30Z
    const next = getNextCronDate('30 14 * * *', from, 'Europe/Rome');
    expect(next.toISOString()).toBe('2026-12-14T13:30:00.000Z');
  });

  it('finds leap year Feb 29 and rejects impossible dates', () => {
    const from = new Date('2026-03-01T00:00:00Z');
    const next = getNextCronDate('0 0 29 2 *', from, 'UTC');
    expect(next.toISOString()).toBe('2028-02-29T00:00:00.000Z');
    expect(() => getNextCronDate('0 0 31 2 *', from, 'UTC')).toThrow(/within 4 years/i);
  });

  it('handles DST spring-forward and fall-back monotonically', () => {
    // Europe/Rome spring-forward: 2026-03-29 02:00 CET -> 03:00 CEST (01:00Z).
    const beforeSpring = new Date('2026-03-29T00:59:00Z');
    const afterSpring = getNextCronDate('0 3 * * *', beforeSpring, 'Europe/Rome');
    expect(afterSpring.toISOString()).toBe('2026-03-29T01:00:00.000Z');
    expect(afterSpring.getTime()).toBeGreaterThan(beforeSpring.getTime());

    // Europe/Rome fall-back: 2026-10-25 03:00 CEST -> 02:00 CET (01:00Z).
    const fallBack = new Date('2026-10-25T01:00:00Z');
    const nextHourly = getNextCronDate('0 2 * * *', fallBack, 'Europe/Rome');
    expect(nextHourly.getTime()).toBeGreaterThan(fallBack.getTime());
    expect(nextHourly.toISOString()).toBe('2026-10-26T01:00:00.000Z');

    const nextAny = getNextCronDate('* * * * *', fallBack, 'Europe/Rome');
    expect(nextAny.getTime()).toBeGreaterThan(fallBack.getTime());
    expect(nextAny.toISOString()).toBe('2026-10-25T01:01:00.000Z');

    // Local timezone path also stays strictly after fromDate across DST.
    const localFallBack = getNextCronDate('0 2 * * *', fallBack);
    expect(localFallBack.getTime()).toBeGreaterThan(fallBack.getTime());
  });

  it('does not overshoot month boundaries on days 27-31', () => {
    const from = new Date('2026-01-31T15:01:00Z');
    const next = getNextCronDate('0 1 1 2 *', from, 'UTC');
    expect(next.toISOString()).toBe('2026-02-01T01:00:00.000Z');

    const from27 = new Date('2026-01-27T15:01:00Z');
    const next27 = getNextCronDate('0 1 1 2 *', from27, 'UTC');
    expect(next27.toISOString()).toBe('2026-02-01T01:00:00.000Z');
  });

  it('does not skip midnight across day boundaries', () => {
    // 2026-06-14 is Sunday; Monday 2026-06-15 00:00Z is only 15 minutes away.
    const from = new Date('2026-06-14T23:45:00Z');
    const next = getNextCronDate('0 0 * * 1', from, 'UTC');
    expect(next.toISOString()).toBe('2026-06-15T00:00:00.000Z');
  });
});
