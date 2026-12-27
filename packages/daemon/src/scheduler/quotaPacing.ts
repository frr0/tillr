import type {
  QuotaBucketId,
  QuotaPacedBucketConfig,
  QuotaPacedBucketDecision,
  QuotaPacedDecision,
  QuotaPacedTimeWindow,
  QuotaPacedTrigger,
  QuotaResponse,
} from '@tillr/shared';
import { isValidTimezone } from './cron.js';
import {
  FALLBACK_QUOTA_POLL_MS,
  getBucketQuota,
  MAX_QUOTA_POLL_MS,
  MIN_QUOTA_POLL_MS,
  parseResetTime,
  PAST_RESET_POLL_MS,
  RESET_JITTER_MS,
} from './quotaReset.js';

export const DEFAULT_MIN_FIVE_HOUR_PCT = 15;
export const DEFAULT_MIN_WEEKLY_PCT = 5;
export const DEFAULT_EXPIRING_THRESHOLD_MS = 60 * 60 * 1000;
export const DEFAULT_MIN_DURATION_MS = 10 * 60 * 1000;
export const DEFAULT_MAX_DURATION_MS = 45 * 60 * 1000;
export const DEFAULT_GRACE_PERIOD_MS = 3 * 60 * 1000;
export const DEFAULT_MAX_CONCURRENT_GLOBAL = 1;

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
const WEEKLY_EXPIRING_BOOST_MS = 12 * 60 * 60 * 1000;
const MIN_EXPIRING_TAIL_MS = 2 * 60 * 1000;
/** A bucket may run only while its weekly pace (remaining share / time share) is at least this. */
const WEEKLY_PACE_MIN_RATIO = 1.2;
/** Caps the required weekly share so a freshly reset week can start. */
const WEEKLY_PACE_MAX_REQUIRED_SHARE = 0.9;
const WEEKLY_PACE_EPSILON = 1e-9;
const WINDOW_SCAN_HORIZON_MS = 8 * 24 * 60 * 60 * 1000;
const MAX_COARSE_STEP_MIN = 30;
const CONCURRENCY_WAIT_MS = 60_000;
const MINUTES_PER_DAY = 24 * 60;

const WEEKDAY_MAP: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

export interface QuotaPacedEvalOptions {
  nowMs?: number;
  busyBuckets?: ReadonlySet<QuotaBucketId>;
  agyBusy?: boolean;
  globalActiveRuns?: number;
  jitterMs?: number;
  /**
   * Set for `new_session` actions only: each bucket must resolve to a model of its own family
   * (`bucket.model ?? actionModel`). Orch jobs derive their models and leave this unset.
   */
  newSessionModel?: { actionModel?: string };
}

export interface ResolvedTimeWindow {
  activeWindow?: QuotaPacedTimeWindow;
  nextTransitionMs?: number;
  nextWindow?: QuotaPacedTimeWindow;
}

interface WallClock {
  dayOfWeek: number;
  minuteOfDay: number;
}

export function isAgyBucket(bucket: QuotaBucketId): boolean {
  return bucket.startsWith('agy:');
}

/**
 * Returns why `model` cannot be launched on `bucket`, or null when they are coherent.
 * agy buckets need an explicit model: without one agy falls back to its default Gemini model.
 */
export function getBucketModelIssue(
  bucket: QuotaBucketId,
  model: string | undefined,
): string | null {
  if (!isAgyBucket(bucket)) return null;
  const family = bucket === 'agy:claude' ? 'Claude' : 'Gemini';
  if (!model) return `Set a ${family} model for this bucket (agy would use its default)`;
  if (model.toLowerCase().startsWith(family.toLowerCase())) return null;
  return `Set a ${family} model for this bucket ("${model}" is not a ${family} model)`;
}

function formatResumeDelay(ms: number): string {
  const totalMin = Math.max(1, Math.ceil(ms / 60_000));
  const days = Math.floor(totalMin / MINUTES_PER_DAY);
  const hours = Math.floor((totalMin % MINUTES_PER_DAY) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${totalMin % 60}m`;
  return `${totalMin}m`;
}

/**
 * Parses a strict 24-hour `HH:MM` wall-clock string (`00:00`–`23:59`) into minutes since midnight.
 */
export function parseTimeOfDayMinutes(hhmm: string): number | null {
  if (typeof hhmm !== 'string') return null;
  const match = /^(\d{2}):(\d{2})$/.exec(hhmm.trim());
  if (!match) return null;
  const hour = Number.parseInt(match[1], 10);
  const minute = Number.parseInt(match[2], 10);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return hour * 60 + minute;
}

function makeWallClockReader(timezone?: string): (epochMs: number) => WallClock {
  if (timezone && isValidTimezone(timezone)) {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    });
    return (epochMs: number): WallClock => {
      const parts = formatter.formatToParts(new Date(epochMs));
      let dayOfWeek = 0;
      let hour = 0;
      let minute = 0;
      for (const p of parts) {
        if (p.type === 'weekday') dayOfWeek = WEEKDAY_MAP[p.value] ?? 0;
        else if (p.type === 'hour') hour = Number.parseInt(p.value, 10) % 24;
        else if (p.type === 'minute') minute = Number.parseInt(p.value, 10);
      }
      return { dayOfWeek, minuteOfDay: hour * 60 + minute };
    };
  }
  return (epochMs: number): WallClock => {
    const d = new Date(epochMs);
    return {
      dayOfWeek: d.getDay(),
      minuteOfDay: d.getHours() * 60 + d.getMinutes(),
    };
  };
}

function dayAllowed(days: number[] | undefined, dayOfWeek: number): boolean {
  if (!days || days.length === 0) return true;
  return days.includes(dayOfWeek);
}

interface CompiledWindow {
  window: QuotaPacedTimeWindow;
  startMin: number;
  endMin: number;
}

function matchesCompiledWindow(c: CompiledWindow, clock: WallClock): boolean {
  const { startMin, endMin, window } = c;
  if (startMin === endMin) {
    // Same start/end covers the full 24h day on matching weekdays.
    return dayAllowed(window.days, clock.dayOfWeek);
  }
  if (startMin < endMin) {
    return (
      clock.minuteOfDay >= startMin &&
      clock.minuteOfDay < endMin &&
      dayAllowed(window.days, clock.dayOfWeek)
    );
  }
  // Overnight wrap-around (e.g. 20:00-09:00).
  if (clock.minuteOfDay >= startMin) {
    return dayAllowed(window.days, clock.dayOfWeek);
  }
  if (clock.minuteOfDay < endMin) {
    const prevDay = (clock.dayOfWeek + 6) % 7;
    return dayAllowed(window.days, prevDay);
  }
  return false;
}

function findMatchingCompiledIndex(compiled: CompiledWindow[], clock: WallClock): number {
  for (let i = 0; i < compiled.length; i++) {
    if (matchesCompiledWindow(compiled[i], clock)) return i;
  }
  return -1;
}

function minutesUntilNextBoundary(minuteOfDay: number, boundaries: number[]): number {
  let minDist = MINUTES_PER_DAY - minuteOfDay; // midnight
  for (const b of boundaries) {
    const dist = b > minuteOfDay ? b - minuteOfDay : MINUTES_PER_DAY - minuteOfDay + b;
    if (dist > 0 && dist < minDist) {
      minDist = dist;
    }
  }
  return Math.max(1, Math.min(minDist, MAX_COARSE_STEP_MIN));
}

/**
 * Resolves the active time window at `nowMs` in the given IANA timezone and computes the next
 * DST-safe epoch ms where the active window changes (scanning up to 8 days ahead).
 */
export function resolveActiveTimeWindow(
  windows: QuotaPacedTimeWindow[] | undefined,
  timezone: string | undefined,
  nowMs: number,
): ResolvedTimeWindow {
  if (!windows || windows.length === 0) return {};

  const compiled: CompiledWindow[] = [];
  const boundarySet = new Set<number>([0]);
  for (const w of windows) {
    const startMin = parseTimeOfDayMinutes(w.startTime);
    const endMin = parseTimeOfDayMinutes(w.endTime);
    if (startMin === null || endMin === null) continue;
    compiled.push({ window: w, startMin, endMin });
    boundarySet.add(startMin);
    boundarySet.add(endMin);
  }
  if (compiled.length === 0) return {};

  const boundaries = [...boundarySet];
  const readClock = makeWallClockReader(timezone);
  const currentIdx = findMatchingCompiledIndex(compiled, readClock(nowMs));
  const activeWindow = currentIdx >= 0 ? compiled[currentIdx].window : undefined;

  const limitMs = nowMs + WINDOW_SCAN_HORIZON_MS;
  let cursorMs = Math.floor(nowMs / 60_000) * 60_000;

  while (cursorMs < limitMs) {
    const clock = readClock(cursorMs);
    const stepMin = minutesUntilNextBoundary(clock.minuteOfDay, boundaries);
    const nextMs = Math.min(limitMs, cursorMs + stepMin * 60_000);
    const elapsedMin = Math.round((nextMs - cursorMs) / 60_000);
    const nextClock = readClock(nextMs);
    const wallDeltaMin =
      (nextClock.minuteOfDay - clock.minuteOfDay + MINUTES_PER_DAY) % MINUTES_PER_DAY;
    const nextIdx = findMatchingCompiledIndex(compiled, nextClock);

    // Probe minute-by-minute when the active window changed OR when DST warped wall-clock time
    // across a multi-minute coarse step (prevents skipping <30m windows in jumped/repeated hours).
    if (nextIdx !== currentIdx || (elapsedMin > 1 && wallDeltaMin !== elapsedMin)) {
      // Refine to the exact first minute boundary inside (cursorMs, nextMs].
      for (let probe = cursorMs + 60_000; probe <= nextMs; probe += 60_000) {
        const probeIdx = findMatchingCompiledIndex(compiled, readClock(probe));
        if (probeIdx !== currentIdx) {
          return {
            ...(activeWindow ? { activeWindow } : {}),
            nextTransitionMs: probe,
            ...(probeIdx >= 0 ? { nextWindow: compiled[probeIdx].window } : {}),
          };
        }
      }
    }
    cursorMs = nextMs;
  }

  return activeWindow ? { activeWindow } : {};
}

function isWindowStricter(
  current: QuotaPacedTimeWindow | undefined,
  next: QuotaPacedTimeWindow | undefined,
): boolean {
  const currAllow = current?.allowRun ?? true;
  const nextAllow = next?.allowRun ?? true;
  if (currAllow && !nextAllow) return true;
  if (!currAllow && nextAllow) return false;
  const currFloor = current?.minFiveHourPct ?? DEFAULT_MIN_FIVE_HOUR_PCT;
  const nextFloor = next?.minFiveHourPct ?? DEFAULT_MIN_FIVE_HOUR_PCT;
  return nextFloor > currFloor;
}

function isWindowMorePermissive(
  current: QuotaPacedTimeWindow | undefined,
  next: QuotaPacedTimeWindow | undefined,
): boolean {
  const currAllow = current?.allowRun ?? true;
  const nextAllow = next?.allowRun ?? true;
  if (!currAllow && nextAllow) return true;
  if (currAllow && !nextAllow) return false;
  const currFloor = current?.minFiveHourPct ?? DEFAULT_MIN_FIVE_HOUR_PCT;
  const nextFloor = next?.minFiveHourPct ?? DEFAULT_MIN_FIVE_HOUR_PCT;
  if (nextFloor < currFloor) return true;
  if ((current?.allowExpiringSurplus ?? true) === false && (next?.allowExpiringSurplus ?? true) === true) {
    return true;
  }
  const currWeekly = current?.minWeeklyPct ?? DEFAULT_MIN_WEEKLY_PCT;
  const nextWeekly = next?.minWeeklyPct ?? DEFAULT_MIN_WEEKLY_PCT;
  return nextWeekly < currWeekly;
}

function clampWakeupIso(targetMs: number, nowMs: number): string {
  const delay = Math.max(MIN_QUOTA_POLL_MS, Math.min(MAX_QUOTA_POLL_MS, targetMs - nowMs));
  return new Date(nowMs + delay).toISOString();
}

interface ScoredCandidate {
  index: number;
  config: QuotaPacedBucketConfig;
  decision: QuotaPacedBucketDecision;
  score: number;
  priority: number;
  expiringSurplus: boolean;
  fiveHourResetsMs: number | null;
  weeklyResetsMs: number | null;
}

/**
 * Pure planner evaluating whether a `quota_paced` schedule should launch now, which bucket/model
 * wins, what dynamic max duration applies, and when to wake up next.
 */
export function evaluateQuotaPacedPlan(
  trigger: QuotaPacedTrigger,
  quota: QuotaResponse | null,
  options?: QuotaPacedEvalOptions,
): QuotaPacedDecision {
  const nowMs = options?.nowMs ?? Date.now();
  const jitterMs = options?.jitterMs ?? RESET_JITTER_MS;
  const globalActiveRuns = options?.globalActiveRuns ?? 0;
  const maxConcurrentGlobal = trigger.maxConcurrentGlobal ?? DEFAULT_MAX_CONCURRENT_GLOBAL;

  const resolved = resolveActiveTimeWindow(trigger.windows, trigger.timezone, nowMs);
  const activeWindow = resolved.activeWindow;
  const activeWindowName = activeWindow?.name;
  const reserveFloor = activeWindow?.minFiveHourPct ?? DEFAULT_MIN_FIVE_HOUR_PCT;
  const minWeeklyPct = activeWindow?.minWeeklyPct ?? DEFAULT_MIN_WEEKLY_PCT;
  const expiringThresholdMs = activeWindow?.expiringThresholdMs ?? DEFAULT_EXPIRING_THRESHOLD_MS;
  const allowRun = activeWindow?.allowRun ?? true;
  const allowExpiringSurplus = activeWindow?.allowExpiringSurplus ?? true;

  const baseMeta = {
    ...(activeWindowName !== undefined ? { activeWindowName } : {}),
    reserveFloorFiveHourPct: reserveFloor,
  };

  if (globalActiveRuns >= maxConcurrentGlobal) {
    const candidates: QuotaPacedBucketDecision[] = trigger.buckets.map((cfg) => ({
      bucket: cfg.bucket,
      eligible: false,
      reason: `Global concurrency limit reached (${globalActiveRuns}/${maxConcurrentGlobal})`,
    }));
    return {
      shouldRun: false,
      reason: `Global concurrency limit reached (${globalActiveRuns}/${maxConcurrentGlobal})`,
      ...baseMeta,
      nextWakeupAt: clampWakeupIso(nowMs + CONCURRENCY_WAIT_MS, nowMs),
      nextWakeupReason: 'concurrency_wait',
      candidates,
    };
  }

  const candidates: QuotaPacedBucketDecision[] = [];
  const scored: ScoredCandidate[] = [];
  const quotaBlockedResetMs: number[] = [];
  const surplusStartWakeupsMs: number[] = [];
  let sawPastReset = false;
  let sawBusyBucket = false;

  for (let index = 0; index < trigger.buckets.length; index++) {
    const cfg = trigger.buckets[index];
    const bucket = cfg.bucket;

    if (cfg.enabled === false) {
      candidates.push({ bucket, eligible: false, reason: 'Bucket disabled' });
      continue;
    }
    if (options?.busyBuckets?.has(bucket)) {
      sawBusyBucket = true;
      candidates.push({ bucket, eligible: false, reason: 'Bucket already running' });
      continue;
    }
    if (isAgyBucket(bucket) && options?.agyBusy) {
      sawBusyBucket = true;
      candidates.push({ bucket, eligible: false, reason: 'AGY runtime busy (cross-bucket lock)' });
      continue;
    }
    if (!quota) {
      candidates.push({ bucket, eligible: false, reason: 'Quota data unavailable' });
      continue;
    }

    const snap = getBucketQuota(quota, bucket);
    if (!snap.found) {
      candidates.push({
        bucket,
        eligible: false,
        reason: snap.error ? `Bucket unavailable (${snap.error})` : `Bucket "${bucket}" not found`,
      });
      continue;
    }
    if (snap.error) {
      candidates.push({ bucket, eligible: false, reason: `Quota unavailable (${snap.error})` });
      continue;
    }
    if (snap.fiveHourRemaining === null) {
      candidates.push({ bucket, eligible: false, reason: 'Five-hour quota unavailable' });
      continue;
    }

    const fiveHourRemaining = snap.fiveHourRemaining;
    const weeklyRemaining = snap.weeklyRemaining ?? undefined;
    const fiveHourResetsMs = parseResetTime(snap.fiveHourResets, nowMs);
    const weeklyResetsMs = parseResetTime(snap.weeklyResets, nowMs);

    const timeTo5hReset =
      fiveHourResetsMs !== null && fiveHourResetsMs > nowMs ? fiveHourResetsMs - nowMs : null;
    const timeToWeeklyReset =
      weeklyResetsMs !== null && weeklyResetsMs > nowMs ? weeklyResetsMs - nowMs : null;

    let weeklyPaceRatio: number | undefined;
    if (weeklyRemaining !== undefined && timeToWeeklyReset !== null) {
      const weeklyFracRemaining = Math.min(1, Math.max(0.02, timeToWeeklyReset / SEVEN_DAYS_MS));
      weeklyPaceRatio = (weeklyRemaining / 100) / weeklyFracRemaining;
    }

    const telemetryBase: Omit<QuotaPacedBucketDecision, 'eligible' | 'reason'> = {
      bucket,
      fiveHourRemaining,
      ...(weeklyRemaining !== undefined ? { weeklyRemaining } : {}),
      ...(fiveHourResetsMs !== null ? { fiveHourResetsAt: new Date(fiveHourResetsMs).toISOString() } : {}),
      ...(weeklyResetsMs !== null ? { weeklyResetsAt: new Date(weeklyResetsMs).toISOString() } : {}),
      ...(weeklyPaceRatio !== undefined ? { weeklyPaceRatio } : {}),
    };

    if (options?.newSessionModel) {
      const modelIssue = getBucketModelIssue(
        bucket,
        cfg.model ?? options.newSessionModel.actionModel,
      );
      if (modelIssue) {
        candidates.push({ ...telemetryBase, eligible: false, reason: modelIssue });
        continue;
      }
    }

    if (fiveHourRemaining <= 0) {
      if (timeTo5hReset !== null && fiveHourResetsMs !== null) {
        quotaBlockedResetMs.push(fiveHourResetsMs);
      } else if (fiveHourResetsMs !== null && fiveHourResetsMs <= nowMs) {
        sawPastReset = true;
      }
      candidates.push({
        ...telemetryBase,
        eligible: false,
        expiringSurplus: false,
        reason: 'Five-hour quota exhausted',
      });
      continue;
    }

    const minSurplusFloor = Math.min(reserveFloor, 10);
    const qualifiesForSurplus =
      allowExpiringSurplus && fiveHourRemaining >= minSurplusFloor;

    const expiringSurplus =
      qualifiesForSurplus &&
      timeTo5hReset !== null &&
      timeTo5hReset >= MIN_EXPIRING_TAIL_MS &&
      timeTo5hReset <= expiringThresholdMs;

    const weeklyExpiring =
      timeToWeeklyReset !== null &&
      timeToWeeklyReset <= expiringThresholdMs &&
      weeklyRemaining !== undefined &&
      weeklyRemaining > 0;

    const weeklyNearResetBoost =
      timeToWeeklyReset !== null &&
      timeToWeeklyReset <= WEEKLY_EXPIRING_BOOST_MS &&
      weeklyRemaining !== undefined &&
      weeklyRemaining > 10;

    if (weeklyRemaining !== undefined && weeklyRemaining <= 0) {
      if (timeToWeeklyReset !== null && weeklyResetsMs !== null) {
        quotaBlockedResetMs.push(weeklyResetsMs);
      } else if (weeklyResetsMs !== null && weeklyResetsMs <= nowMs) {
        sawPastReset = true;
      }
      candidates.push({
        ...telemetryBase,
        eligible: false,
        expiringSurplus,
        reason: 'Weekly quota exhausted',
      });
      continue;
    }

    if (weeklyRemaining !== undefined && weeklyRemaining <= minWeeklyPct && !weeklyExpiring) {
      if (timeToWeeklyReset !== null && weeklyResetsMs !== null) {
        quotaBlockedResetMs.push(weeklyResetsMs);
      } else if (weeklyResetsMs !== null && weeklyResetsMs <= nowMs) {
        sawPastReset = true;
      }
      candidates.push({
        ...telemetryBase,
        eligible: false,
        expiringSurplus,
        reason: `Weekly quota ${weeklyRemaining}% is at or below reserve floor ${minWeeklyPct}%`,
      });
      continue;
    }

    // Weekly pace gate: expiring 5h surplus does not bypass it; only the last hours of the week do.
    if (
      weeklyRemaining !== undefined &&
      weeklyResetsMs !== null &&
      timeToWeeklyReset !== null &&
      timeToWeeklyReset > WEEKLY_EXPIRING_BOOST_MS &&
      weeklyRemaining / 100 + WEEKLY_PACE_EPSILON <
        Math.min(
          WEEKLY_PACE_MIN_RATIO * (timeToWeeklyReset / SEVEN_DAYS_MS),
          WEEKLY_PACE_MAX_REQUIRED_SHARE,
        )
    ) {
      // Time left until the reset at which the remaining share is back on pace.
      const resumeTimeLeftMs = Math.max(
        WEEKLY_EXPIRING_BOOST_MS,
        Math.floor((weeklyRemaining / 100 / WEEKLY_PACE_MIN_RATIO) * SEVEN_DAYS_MS),
      );
      const resumeAtMs = weeklyResetsMs - resumeTimeLeftMs;
      quotaBlockedResetMs.push(resumeAtMs);
      // Truncate so a ratio just under the minimum is not displayed as equal to it.
      const shownRatio = (Math.floor((weeklyPaceRatio ?? 0) * 100) / 100).toFixed(2);
      candidates.push({
        ...telemetryBase,
        eligible: false,
        expiringSurplus,
        reason: `Weekly pace ${shownRatio} is below ${WEEKLY_PACE_MIN_RATIO.toFixed(2)}; resumes in ${formatResumeDelay(resumeAtMs - nowMs)}`,
      });
      continue;
    }

    if (!allowRun) {
      if (!expiringSurplus) {
        if (qualifiesForSurplus && timeTo5hReset !== null && fiveHourResetsMs !== null) {
          const surplusStartMs = fiveHourResetsMs - expiringThresholdMs;
          if (surplusStartMs > nowMs) {
            surplusStartWakeupsMs.push(surplusStartMs);
          }
        }
        const winLabel = activeWindowName ? `"${activeWindowName}"` : 'paused';
        candidates.push({
          ...telemetryBase,
          eligible: false,
          expiringSurplus,
          reason: `Blocked by time window ${winLabel}`,
        });
        continue;
      }
    } else {
      const normalOk = fiveHourRemaining >= reserveFloor;
      if (!normalOk && !expiringSurplus) {
        if (timeTo5hReset !== null && fiveHourResetsMs !== null) {
          quotaBlockedResetMs.push(fiveHourResetsMs);
          if (qualifiesForSurplus) {
            const surplusStartMs = fiveHourResetsMs - expiringThresholdMs;
            if (surplusStartMs > nowMs) {
              surplusStartWakeupsMs.push(surplusStartMs);
            }
          }
        } else if (fiveHourResetsMs !== null && fiveHourResetsMs <= nowMs) {
          sawPastReset = true;
        }
        candidates.push({
          ...telemetryBase,
          eligible: false,
          expiringSurplus,
          reason: `Five-hour quota ${fiveHourRemaining}% is below ${reserveFloor}% reserve floor`,
        });
        continue;
      }
    }

    const baseHeadroom = Math.max(1, fiveHourRemaining - (expiringSurplus ? 0 : reserveFloor));
    const surplusBonus =
      expiringSurplus && timeTo5hReset !== null
        ? 40 * (1 - timeTo5hReset / expiringThresholdMs)
        : 0;

    const weeklyMultiplier = weeklyNearResetBoost ? 1.5 : 1;

    const priority = cfg.priority ?? 1;
    const score = Number(((baseHeadroom + surplusBonus) * weeklyMultiplier * priority).toFixed(4));

    const decision: QuotaPacedBucketDecision = {
      ...telemetryBase,
      eligible: true,
      score,
      expiringSurplus,
      reason: expiringSurplus ? 'Eligible (expiring 5h surplus)' : 'Eligible',
    };
    candidates.push(decision);
    scored.push({
      index,
      config: cfg,
      decision,
      score,
      priority,
      expiringSurplus,
      fiveHourResetsMs,
      weeklyResetsMs,
    });
  }

  if (scored.length > 0) {
    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (b.priority !== a.priority) return b.priority - a.priority;
      return a.index - b.index;
    });

    const winner = scored[0];
    const cap = Math.min(
      trigger.maxDurationMs ?? DEFAULT_MAX_DURATION_MS,
      activeWindow?.maxDurationMs ?? Infinity,
    );
    const minDur = Math.min(trigger.minDurationMs ?? DEFAULT_MIN_DURATION_MS, cap);
    let computedMaxDurationMs = cap;

    const selectedSolelyDueToSurplus =
      winner.expiringSurplus &&
      (!allowRun || (winner.decision.fiveHourRemaining ?? 0) < reserveFloor);
    const bypassStricterWindow =
      selectedSolelyDueToSurplus && (resolved.nextWindow?.allowExpiringSurplus ?? true);

    if (
      resolved.nextTransitionMs !== undefined &&
      isWindowStricter(activeWindow, resolved.nextWindow) &&
      !bypassStricterWindow
    ) {
      const remainingMs = resolved.nextTransitionMs - nowMs;
      const nextIsPaused = (resolved.nextWindow?.allowRun ?? true) === false;
      if (nextIsPaused && remainingMs < minDur) {
        return {
          shouldRun: false,
          reason: `Only ${Math.round(remainingMs / 60_000)}m before paused window; deferring`,
          ...baseMeta,
          nextWakeupAt: clampWakeupIso(resolved.nextTransitionMs, nowMs),
          nextWakeupReason: 'window_transition',
          candidates,
        };
      }
      computedMaxDurationMs = Math.min(computedMaxDurationMs, Math.max(minDur, remainingMs));
    }

    if (selectedSolelyDueToSurplus && winner.fiveHourResetsMs !== null && winner.fiveHourResetsMs > nowMs) {
      const timeLeft = winner.fiveHourResetsMs - nowMs;
      computedMaxDurationMs = Math.min(computedMaxDurationMs, Math.max(MIN_EXPIRING_TAIL_MS, timeLeft));
    } else {
      computedMaxDurationMs = Math.max(minDur, Math.min(cap, computedMaxDurationMs));
    }

    return {
      shouldRun: true,
      selectedBucket: winner.config.bucket,
      ...(winner.config.model !== undefined ? { selectedModel: winner.config.model } : {}),
      ...(winner.config.effort !== undefined ? { selectedEffort: winner.config.effort } : {}),
      reason: winner.expiringSurplus
        ? `Selected ${winner.config.bucket} (expiring 5h surplus, score ${winner.score})`
        : `Selected ${winner.config.bucket} (score ${winner.score})`,
      ...baseMeta,
      computedMaxDurationMs,
      candidates,
    };
  }

  // No eligible candidates — choose the earliest meaningful wakeup.
  const wakeups: Array<{
    ms: number;
    reason: 'quota_reset' | 'window_transition' | 'concurrency_wait';
  }> = [];
  if (
    resolved.nextTransitionMs !== undefined &&
    resolved.nextTransitionMs > nowMs &&
    isWindowMorePermissive(activeWindow, resolved.nextWindow)
  ) {
    wakeups.push({ ms: resolved.nextTransitionMs, reason: 'window_transition' });
  }
  const futureResets = quotaBlockedResetMs.filter((ms) => ms > nowMs);
  if (futureResets.length > 0) {
    wakeups.push({ ms: Math.min(...futureResets) + jitterMs, reason: 'quota_reset' });
  }
  if (surplusStartWakeupsMs.length > 0) {
    wakeups.push({ ms: Math.min(...surplusStartWakeupsMs), reason: 'quota_reset' });
  }
  if (sawPastReset) {
    wakeups.push({ ms: nowMs + PAST_RESET_POLL_MS, reason: 'quota_reset' });
  }
  if (sawBusyBucket) {
    wakeups.push({ ms: nowMs + CONCURRENCY_WAIT_MS, reason: 'concurrency_wait' });
  }

  let nextWakeupAt: string;
  let nextWakeupReason: QuotaPacedDecision['nextWakeupReason'];
  if (wakeups.length > 0) {
    wakeups.sort((a, b) => a.ms - b.ms);
    nextWakeupAt = clampWakeupIso(wakeups[0].ms, nowMs);
    nextWakeupReason = wakeups[0].reason;
  } else {
    nextWakeupAt = clampWakeupIso(nowMs + FALLBACK_QUOTA_POLL_MS, nowMs);
    nextWakeupReason = 'poll_fallback';
  }

  const reason =
    trigger.buckets.length === 0
      ? 'No buckets configured'
      : !allowRun
        ? `Blocked by time window ${activeWindowName ? `"${activeWindowName}"` : 'paused'}`
        : sawBusyBucket && futureResets.length === 0
          ? 'All eligible buckets are currently busy'
          : 'No quota bucket meets eligibility criteria';

  return {
    shouldRun: false,
    reason,
    ...baseMeta,
    nextWakeupAt,
    nextWakeupReason,
    candidates,
  };
}
