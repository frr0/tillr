import type { QuotaBucketId, QuotaResponse, ScheduleTrigger } from '@tillr/shared';
import { isValidTimezone } from './cron.js';

export interface BucketQuotaSnapshot {
  found: boolean;
  fiveHourRemaining: number | null;
  weeklyRemaining: number | null;
  fiveHourResets?: string;
  weeklyResets?: string;
  error?: string;
  updatedAt?: string;
}

export interface QuotaEvaluation {
  ready: boolean;
  found: boolean;
  unavailable?: boolean;
  remainingFiveHourPct?: number;
  remainingWeeklyPct?: number;
  resetsAt?: string;
  resetsAtMs?: number;
  note: string;
}

export const RESET_JITTER_MS = 15_000;
export const MIN_QUOTA_POLL_MS = 30_000;
export const PAST_RESET_POLL_MS = 60_000;
export const FALLBACK_QUOTA_POLL_MS = 10 * 60_000;
export const MAX_QUOTA_POLL_MS = 60 * 60_000;
export const CLOCK_PAST_GRACE_MS = 5 * 60_000;

const MONTH_INDEX: Record<string, number> = {
  jan: 0, january: 0,
  feb: 1, february: 1,
  mar: 2, march: 2,
  apr: 3, april: 3,
  may: 4,
  jun: 5, june: 5,
  jul: 6, july: 6,
  aug: 7, august: 7,
  sep: 8, sept: 8, september: 8,
  oct: 9, october: 9,
  nov: 10, november: 10,
  dec: 11, december: 11,
};

const TZ_OFFSETS_MIN: Record<string, number> = {
  UTC: 0, GMT: 0, Z: 0,
  CET: 60, CEST: 120,
  WET: 0, WEST: 60,
  EET: 120, EEST: 180,
  EST: -300, EDT: -240,
  CST: -360, CDT: -300,
  MST: -420, MDT: -360,
  PST: -480, PDT: -420,
  IST: 330, JST: 540,
};

function convertTo24Hour(hour: number, meridiem?: string): number | null {
  if (!meridiem) {
    return hour >= 0 && hour <= 23 ? hour : null;
  }
  const m = meridiem.toLowerCase();
  if (hour < 1 || hour > 12) return null;
  if (m === 'am') return hour === 12 ? 0 : hour;
  if (m === 'pm') return hour === 12 ? 12 : hour + 12;
  return null;
}

/**
 * Converts a wall-clock date/time in an IANA timezone to UTC epoch ms.
 * Two-pass offset refinement handles DST boundaries accurately.
 */
function zonedWallToEpochMs(
  year: number,
  monthZeroBased: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  timeZone: string,
): number | null {
  if (!isValidTimezone(timeZone)) return null;
  const wallUtc = Date.UTC(year, monthZeroBased, day, hour, minute, second, 0);
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const offsetAt = (epochMs: number): number => {
    const parts = formatter.formatToParts(new Date(epochMs));
    let y = 0, mo = 0, d = 0, h = 0, mi = 0, s = 0;
    for (const p of parts) {
      if (p.type === 'year') y = Number.parseInt(p.value, 10);
      else if (p.type === 'month') mo = Number.parseInt(p.value, 10);
      else if (p.type === 'day') d = Number.parseInt(p.value, 10);
      else if (p.type === 'hour') h = Number.parseInt(p.value, 10) % 24;
      else if (p.type === 'minute') mi = Number.parseInt(p.value, 10);
      else if (p.type === 'second') s = Number.parseInt(p.value, 10);
    }
    return Date.UTC(y, mo - 1, d, h, mi, s, 0) - epochMs;
  };
  const firstGuess = wallUtc - offsetAt(wallUtc);
  return wallUtc - offsetAt(firstGuess);
}

function getDatePartsInTz(epochMs: number, timeZone?: string): { year: number; month: number; day: number } {
  if (!timeZone || !isValidTimezone(timeZone)) {
    const d = new Date(epochMs);
    return { year: d.getFullYear(), month: d.getMonth(), day: d.getDate() };
  }
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  let year = 1970, month = 0, day = 1;
  for (const p of formatter.formatToParts(new Date(epochMs))) {
    if (p.type === 'year') year = Number.parseInt(p.value, 10);
    else if (p.type === 'month') month = Number.parseInt(p.value, 10) - 1;
    else if (p.type === 'day') day = Number.parseInt(p.value, 10);
  }
  return { year, month, day };
}

function buildWallTimestamp(
  year: number,
  monthZeroBased: number,
  day: number,
  hour: number,
  minute: number,
  timeZone?: string,
  tzAbbrev?: string,
  second = 0,
): number | null {
  if (timeZone) {
    return zonedWallToEpochMs(year, monthZeroBased, day, hour, minute, second, timeZone);
  }
  if (tzAbbrev) {
    const offsetMin = TZ_OFFSETS_MIN[tzAbbrev.toUpperCase()];
    if (offsetMin !== undefined) {
      return Date.UTC(year, monthZeroBased, day, hour, minute, second, 0) - offsetMin * 60_000;
    }
  }
  const local = new Date(year, monthZeroBased, day, hour, minute, second, 0);
  return Number.isFinite(local.getTime()) ? local.getTime() : null;
}

/**
 * Parses CLI quota reset strings into epoch milliseconds.
 * Supports:
 * - Relative durations: `"in 2h 15m"`, `"45m"`, `"1d 3h 10m"`, `"30s"`
 * - ISO timestamps: `"2026-12-19T15:58:13Z"`
 * - Date + time + optional TZ abbrev: `"2026-12-14 13:46 CET"`
 * - Month/day + time + optional `(IANA/TZ)`: `"Dec 14, 2:20pm (Europe/Rome)"`, `"Mar 12 at 4pm"`
 * - Clock times: `"3:00pm"`, `"14:30"`, `"4am"` (rolls to tomorrow if already passed)
 */
export function parseResetTime(raw: string | undefined, nowMs: number = Date.now()): number | null {
  if (!raw || typeof raw !== 'string') return null;
  let s = raw.trim().replace(/^resets?\s+/i, '').trim();
  if (!s) return null;

  // 1. Relative durations ("in 2h 15m", "45m", "1d 2h", "30s")
  const relStripped = s.replace(/^in\s+/i, '').trim();
  if (/^(?:\d+\s*[dhms]\s*)+$/i.test(relStripped)) {
    let totalMs = 0;
    const re = /(\d+)\s*([dhms])/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(relStripped)) !== null) {
      const n = Number.parseInt(m[1], 10);
      const unit = m[2].toLowerCase();
      if (unit === 'd') totalMs += n * 86_400_000;
      else if (unit === 'h') totalMs += n * 3_600_000;
      else if (unit === 'm') totalMs += n * 60_000;
      else if (unit === 's') totalMs += n * 1_000;
    }
    return totalMs > 0 ? nowMs + totalMs : null;
  }

  // Extract optional trailing "(Europe/Rome)" IANA timezone
  let ianaTz: string | undefined;
  const tzParenMatch = /\s*\(([^)]+)\)\s*$/.exec(s);
  if (tzParenMatch) {
    const candidate = tzParenMatch[1].trim();
    if (isValidTimezone(candidate)) {
      ianaTz = candidate;
      s = s.slice(0, tzParenMatch.index).trim();
    }
  }

  // 2. ISO 8601 timestamps
  if (/^\d{4}-\d{2}-\d{2}T/.test(s)) {
    const parsed = Date.parse(s);
    return Number.isFinite(parsed) ? parsed : null;
  }

  // 3. "YYYY-MM-DD HH:mm[:ss] [TZ]"
  const isoSpaceMatch = /^(\d{4})-(\d{2})-(\d{2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s+([A-Za-z]+))?$/.exec(s);
  if (isoSpaceMatch) {
    const year = Number.parseInt(isoSpaceMatch[1], 10);
    const month = Number.parseInt(isoSpaceMatch[2], 10) - 1;
    const day = Number.parseInt(isoSpaceMatch[3], 10);
    const hour = Number.parseInt(isoSpaceMatch[4], 10);
    const minute = Number.parseInt(isoSpaceMatch[5], 10);
    const second = isoSpaceMatch[6] ? Number.parseInt(isoSpaceMatch[6], 10) : 0;
    const tzAbbrev = isoSpaceMatch[7];
    if (month < 0 || month > 11 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
      return null;
    }
    const ts = buildWallTimestamp(year, month, day, hour, minute, ianaTz, tzAbbrev, second);
    if (ts !== null) return ts;
    const fallback = Date.parse(s);
    return Number.isFinite(fallback) ? fallback : null;
  }

  // 4. "Dec 14, 2:20pm" / "Mar 12 at 4pm" / "Dec 15, 2026 16:00"
  const monthDayMatch =
    /^([A-Za-z]+)\s+(\d{1,2})(?:,?\s+(\d{4}))?(?:,?\s+(?:at\s+)?)(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s+([A-Za-z]{2,5}))?$/i.exec(s);
  if (monthDayMatch) {
    const monthIdx = MONTH_INDEX[monthDayMatch[1].toLowerCase()];
    if (monthIdx !== undefined) {
      const day = Number.parseInt(monthDayMatch[2], 10);
      const explicitYear = monthDayMatch[3] ? Number.parseInt(monthDayMatch[3], 10) : undefined;
      const hour24 = convertTo24Hour(Number.parseInt(monthDayMatch[4], 10), monthDayMatch[6]);
      const minute = monthDayMatch[5] ? Number.parseInt(monthDayMatch[5], 10) : 0;
      const tzAbbrev = monthDayMatch[7];
      if (hour24 !== null && minute >= 0 && minute <= 59 && day >= 1 && day <= 31) {
        const ref = getDatePartsInTz(nowMs, ianaTz);
        let year = explicitYear ?? ref.year;
        let ts = buildWallTimestamp(year, monthIdx, day, hour24, minute, ianaTz, tzAbbrev);
        if (ts !== null && explicitYear === undefined && ts < nowMs - 86_400_000) {
          year += 1;
          ts = buildWallTimestamp(year, monthIdx, day, hour24, minute, ianaTz, tzAbbrev);
        }
        if (ts !== null) return ts;
      }
    }
  }

  // 5. Clock time only: "3:00pm", "4am", "14:30"
  const clockMatch = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s+([A-Za-z]{2,5}))?$/i.exec(s);
  if (clockMatch && (clockMatch[2] !== undefined || clockMatch[3] !== undefined)) {
    const hour24 = convertTo24Hour(Number.parseInt(clockMatch[1], 10), clockMatch[3]);
    const minute = clockMatch[2] ? Number.parseInt(clockMatch[2], 10) : 0;
    const tzAbbrev = clockMatch[4];
    if (hour24 !== null && minute >= 0 && minute <= 59) {
      const ref = getDatePartsInTz(nowMs, ianaTz);
      let ts = buildWallTimestamp(ref.year, ref.month, ref.day, hour24, minute, ianaTz, tzAbbrev);
      if (ts !== null && ts < nowMs - CLOCK_PAST_GRACE_MS) {
        ts = buildWallTimestamp(ref.year, ref.month, ref.day + 1, hour24, minute, ianaTz, tzAbbrev);
      }
      if (ts !== null) return ts;
    }
  }

  return null;
}

export function getBucketQuota(quota: QuotaResponse, bucket: QuotaBucketId): BucketQuotaSnapshot {
  if (bucket === 'agy:gemini') {
    return {
      found: true,
      fiveHourRemaining: quota.agy.fiveHourRemaining,
      weeklyRemaining: quota.agy.weeklyRemaining,
      fiveHourResets: quota.agy.fiveHourResets,
      weeklyResets: quota.agy.weeklyResets,
      error: quota.agy.error,
      updatedAt: quota.agy.updatedAt,
    };
  }
  if (bucket === 'agy:claude') {
    const secondary = quota.agy.secondary;
    if (!secondary) {
      return {
        found: false,
        fiveHourRemaining: null,
        weeklyRemaining: null,
        error: quota.agy.error,
        updatedAt: quota.agy.updatedAt,
      };
    }
    return {
      found: true,
      fiveHourRemaining: secondary.fiveHourRemaining,
      weeklyRemaining: secondary.weeklyRemaining,
      fiveHourResets: secondary.fiveHourResets,
      weeklyResets: secondary.weeklyResets,
      error: quota.agy.error,
      updatedAt: quota.agy.updatedAt,
    };
  }
  if (bucket === 'claude') {
    return {
      found: true,
      fiveHourRemaining: quota.claude.fiveHourRemaining,
      weeklyRemaining: quota.claude.weeklyRemaining,
      fiveHourResets: quota.claude.fiveHourResets,
      weeklyResets: quota.claude.weeklyResets,
      error: quota.claude.error,
      updatedAt: quota.claude.updatedAt,
    };
  }
  return {
    found: false,
    fiveHourRemaining: null,
    weeklyRemaining: null,
  };
}

export function evaluateQuotaReady(
  quota: QuotaResponse,
  trigger: Extract<ScheduleTrigger, { kind: 'quota_ready' }>,
  nowMs: number = Date.now(),
): QuotaEvaluation {
  const snap = getBucketQuota(quota, trigger.bucket);
  const fiveMs = parseResetTime(snap.fiveHourResets, nowMs);
  const weekMs = parseResetTime(snap.weeklyResets, nowMs);

  const base: Pick<QuotaEvaluation, 'found' | 'remainingFiveHourPct' | 'remainingWeeklyPct'> = {
    found: snap.found,
    ...(snap.fiveHourRemaining !== null ? { remainingFiveHourPct: snap.fiveHourRemaining } : {}),
    ...(snap.weeklyRemaining !== null ? { remainingWeeklyPct: snap.weeklyRemaining } : {}),
  };

  if (!snap.found) {
    return {
      ...base,
      ready: false,
      unavailable: true,
      note: snap.error
        ? `Quota bucket "${trigger.bucket}" unavailable (${snap.error})`
        : `Quota bucket "${trigger.bucket}" not found`,
    };
  }

  if (snap.error) {
    return {
      ...base,
      ready: false,
      unavailable: true,
      note: `Quota unavailable (${snap.error})`,
    };
  }

  if (snap.fiveHourRemaining === null && snap.weeklyRemaining === null) {
    return {
      ...base,
      ready: false,
      unavailable: true,
      note: 'Quota data unavailable',
    };
  }

  const requireWeekly = trigger.requireWeeklyAvailable ?? true;
  const weeklyExhausted =
    requireWeekly && snap.weeklyRemaining !== null && snap.weeklyRemaining <= 0;

  if (weeklyExhausted) {
    return {
      ...base,
      ready: false,
      ...(weekMs !== null ? { resetsAtMs: weekMs, resetsAt: new Date(weekMs).toISOString() } : {}),
      note: 'Weekly quota exhausted',
    };
  }

  const threshold = trigger.minFiveHourPct;
  const fiveOk =
    snap.fiveHourRemaining === null
      ? true
      : threshold !== undefined
        ? snap.fiveHourRemaining >= threshold
        : snap.fiveHourRemaining > 0;

  if (!fiveOk) {
    const needed = threshold !== undefined ? `${threshold}%` : '>0%';
    return {
      ...base,
      ready: false,
      ...(fiveMs !== null ? { resetsAtMs: fiveMs, resetsAt: new Date(fiveMs).toISOString() } : {}),
      note: `Five-hour quota ${snap.fiveHourRemaining}% is below ${needed}`,
    };
  }

  // Quota is ready; still report the earliest known reset time (used by waitForReset).
  const candidateResets = [fiveMs, weekMs].filter((t): t is number => t !== null);
  const earliestMs = candidateResets.length > 0 ? Math.min(...candidateResets) : null;

  return {
    ...base,
    ready: true,
    ...(earliestMs !== null ? { resetsAtMs: earliestMs, resetsAt: new Date(earliestMs).toISOString() } : {}),
    note: 'Quota ready',
  };
}

export function computeNextQuotaPollMs(
  evaluation: QuotaEvaluation,
  nowMs: number,
  targetResetMs?: number,
): number {
  const resetMs = targetResetMs ?? evaluation.resetsAtMs;
  if (resetMs !== undefined && Number.isFinite(resetMs)) {
    if (resetMs > nowMs) {
      const aligned = resetMs - nowMs + RESET_JITTER_MS;
      return Math.max(MIN_QUOTA_POLL_MS, Math.min(MAX_QUOTA_POLL_MS, aligned));
    }
    return PAST_RESET_POLL_MS;
  }
  return FALLBACK_QUOTA_POLL_MS;
}
