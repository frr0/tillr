/**
 * Pure TypeScript 5-field cron expression parser, validator, and next-run calculator.
 *
 * Fields: minute (0-59) hour (0-23) day-of-month (1-31) month (1-12) day-of-week (0-7, 0 and 7 = Sunday)
 * Syntax: `*`, `* /n`, `a`, `a/n`, `a-b`, `a-b/n`, and comma-separated lists of those forms.
 * DOM/DOW semantics follow standard Vixie cron: if both are restricted (neither is `*`),
 * a date matches when either DOM or DOW matches; otherwise both must match.
 */

export interface CronField {
  wildcard: boolean;
  values: Set<number>;
}

export interface ParsedCron {
  expression: string;
  minute: CronField;
  hour: CronField;
  dayOfMonth: CronField;
  month: CronField;
  dayOfWeek: CronField;
}

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function parseIntStrict(raw: string, label: string): number {
  if (!/^\d+$/.test(raw)) {
    throw new Error(`Invalid cron ${label} value "${raw}"`);
  }
  return Number.parseInt(raw, 10);
}

function parseCronField(
  raw: string,
  min: number,
  max: number,
  label: string,
  normalize?: (value: number) => number,
): CronField {
  if (!raw) {
    throw new Error(`Empty cron ${label} field`);
  }
  const values = new Set<number>();
  const parts = raw.split(',');
  let isWildcard = raw === '*';

  for (const part of parts) {
    if (!part) {
      throw new Error(`Invalid empty segment in cron ${label} field "${raw}"`);
    }
    const stepSplit = part.split('/');
    if (stepSplit.length > 2) {
      throw new Error(`Invalid step syntax "${part}" in cron ${label} field`);
    }
    const rangeExpr = stepSplit[0];
    const step = stepSplit.length === 2 ? parseIntStrict(stepSplit[1], `${label} step`) : 1;
    if (step < 1) {
      throw new Error(`Cron ${label} step must be >= 1 in "${part}"`);
    }

    let start: number;
    let end: number;
    if (rangeExpr === '*') {
      start = min;
      end = max;
      if (parts.length === 1 && step === 1) {
        isWildcard = true;
      }
    } else if (rangeExpr.includes('-')) {
      const bounds = rangeExpr.split('-');
      if (bounds.length !== 2) {
        throw new Error(`Invalid range "${rangeExpr}" in cron ${label} field`);
      }
      start = parseIntStrict(bounds[0], label);
      end = parseIntStrict(bounds[1], label);
      if (start < min || start > max || end < min || end > max) {
        throw new Error(`Cron ${label} range "${rangeExpr}" out of bounds (${min}-${max})`);
      }
      if (start > end) {
        throw new Error(`Cron ${label} range start exceeds end in "${rangeExpr}"`);
      }
    } else {
      start = parseIntStrict(rangeExpr, label);
      if (start < min || start > max) {
        throw new Error(`Cron ${label} value ${start} out of bounds (${min}-${max})`);
      }
      end = stepSplit.length === 2 ? max : start;
    }

    for (let v = start; v <= end; v += step) {
      values.add(normalize ? normalize(v) : v);
    }
  }

  if (values.size === 0) {
    throw new Error(`Cron ${label} field "${raw}" produced no matching values`);
  }

  return { wildcard: isWildcard, values };
}

export function isValidTimezone(timezone: string): boolean {
  if (!timezone || typeof timezone !== 'string') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    return true;
  } catch {
    return false;
  }
}

export function parseCronExpression(expression: string): ParsedCron {
  if (typeof expression !== 'string') {
    throw new Error('Cron expression must be a string');
  }
  const normalized = expression.trim().replace(/\s+/g, ' ');
  if (!normalized) {
    throw new Error('Cron expression cannot be empty');
  }
  const fields = normalized.split(' ');
  if (fields.length !== 5) {
    throw new Error(`Invalid cron expression: expected 5 fields, got ${fields.length}`);
  }
  return {
    expression: normalized,
    minute: parseCronField(fields[0], 0, 59, 'minute'),
    hour: parseCronField(fields[1], 0, 23, 'hour'),
    dayOfMonth: parseCronField(fields[2], 1, 31, 'day-of-month'),
    month: parseCronField(fields[3], 1, 12, 'month'),
    dayOfWeek: parseCronField(fields[4], 0, 7, 'day-of-week', (v) => (v === 7 ? 0 : v)),
  };
}

export function validateCronExpression(expression: string, timezone?: string): string | null {
  try {
    parseCronExpression(expression);
  } catch (err) {
    return (err as Error).message;
  }
  if (timezone !== undefined && !isValidTimezone(timezone)) {
    return `Invalid timezone "${timezone}"`;
  }
  return null;
}

function matchesDay(cron: ParsedCron, dayOfMonth: number, dayOfWeek: number): boolean {
  if (cron.dayOfMonth.wildcard && cron.dayOfWeek.wildcard) return true;
  if (cron.dayOfMonth.wildcard) return cron.dayOfWeek.values.has(dayOfWeek);
  if (cron.dayOfWeek.wildcard) return cron.dayOfMonth.values.has(dayOfMonth);
  // Standard Vixie cron: both restricted => OR
  return cron.dayOfMonth.values.has(dayOfMonth) || cron.dayOfWeek.values.has(dayOfWeek);
}

interface WallParts {
  month: number;
  day: number;
  hour: number;
  minute: number;
  dayOfWeek: number;
}

function getLocalParts(date: Date): WallParts {
  return {
    month: date.getMonth() + 1,
    day: date.getDate(),
    hour: date.getHours(),
    minute: date.getMinutes(),
    dayOfWeek: date.getDay(),
  };
}

function getTzParts(date: Date, formatter: Intl.DateTimeFormat): WallParts {
  const parts = formatter.formatToParts(date);
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let dayOfWeek = 0;
  for (const part of parts) {
    if (part.type === 'month') month = Number.parseInt(part.value, 10);
    else if (part.type === 'day') day = Number.parseInt(part.value, 10);
    else if (part.type === 'hour') hour = Number.parseInt(part.value, 10) % 24;
    else if (part.type === 'minute') minute = Number.parseInt(part.value, 10);
    else if (part.type === 'weekday') dayOfWeek = WEEKDAY_MAP[part.value] ?? 0;
  }
  return { month, day, hour, minute, dayOfWeek };
}

/** Max search horizon: ~4 years + 1 week to cover leap-year Feb 29 schedules. */
const MAX_SEARCH_MS = (4 * 366 + 7) * 24 * 60 * 60_000;

export function getNextCronDate(
  expression: string,
  fromDate: Date = new Date(),
  timezone?: string,
): Date {
  const cron = parseCronExpression(expression);
  if (timezone !== undefined && !isValidTimezone(timezone)) {
    throw new Error(`Invalid timezone "${timezone}"`);
  }

  const fromMs = fromDate.getTime();
  if (!Number.isFinite(fromMs)) {
    throw new Error('Invalid reference date for cron calculation');
  }

  const limitMs = fromMs + MAX_SEARCH_MS;
  // Start at the next whole minute strictly after fromDate.
  const startMs = Math.floor(fromMs / 60_000) * 60_000 + 60_000;

  if (!timezone) {
    const candidate = new Date(startMs);
    while (candidate.getTime() <= limitMs) {
      const parts = getLocalParts(candidate);
      if (!cron.month.values.has(parts.month)) {
        candidate.setMonth(candidate.getMonth() + 1, 1);
        candidate.setHours(0, 0, 0, 0);
        continue;
      }
      if (!matchesDay(cron, parts.day, parts.dayOfWeek)) {
        candidate.setDate(candidate.getDate() + 1);
        candidate.setHours(0, 0, 0, 0);
        continue;
      }
      if (!cron.hour.values.has(parts.hour)) {
        candidate.setHours(candidate.getHours() + 1, 0, 0, 0);
        continue;
      }
      if (!cron.minute.values.has(parts.minute)) {
        candidate.setMinutes(candidate.getMinutes() + 1, 0, 0);
        continue;
      }
      return candidate;
    }
  } else {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
      hourCycle: 'h23',
    });
    let ms = startMs;
    while (ms <= limitMs) {
      const parts = getTzParts(new Date(ms), formatter);
      if (!cron.month.values.has(parts.month)) {
        // Conservative jump that never overshoots a month boundary (even across DST or Feb 28).
        ms += 12 * 60 * 60_000;
        continue;
      }
      if (!matchesDay(cron, parts.day, parts.dayOfWeek)) {
        // Stay conservative around DST transitions (never jump more than 12h).
        const minsLeftInDay = (23 - parts.hour) * 60 + (60 - parts.minute);
        ms += Math.max(30, Math.min(minsLeftInDay, 12 * 60)) * 60_000;
        continue;
      }
      if (!cron.hour.values.has(parts.hour)) {
        // Never jump more than 30 min when minute is 0 (handles half-hour DST shifts safely).
        const minsLeftInHour = 60 - parts.minute;
        ms += Math.max(1, Math.min(minsLeftInHour, 30)) * 60_000;
        continue;
      }
      if (!cron.minute.values.has(parts.minute)) {
        ms += 60_000;
        continue;
      }
      return new Date(ms);
    }
  }

  throw new Error(`Cron expression "${cron.expression}" has no matching date within 4 years`);
}
