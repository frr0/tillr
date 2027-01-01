import type {
  AgentType,
  ClaudePermissionMode,
  CreateScheduleRequest,
  EffortLevel,
  NativeBillingMode,
  QuotaPacedBucketConfig,
  QuotaPacedTimeWindow,
  ScheduleAction,
  ScheduleIssueWorkerConfig,
  ScheduleMissedPolicy,
  ScheduleTrigger,
  UpdateScheduleRequest,
} from '@tillr/shared';
import { KNOWN_QUOTA_BUCKETS, NATIVE_BILLING_MODES } from '@tillr/shared';
import { isAgentType } from '../agents.js';
import { isValidTimezone, validateCronExpression } from './cron.js';
import { GH_REPO_REGEX, hasPullRequestSources, isIssueWorkerEnabled } from './issueWorker.js';
import {
  DEFAULT_MAX_DURATION_MS,
  DEFAULT_MIN_DURATION_MS,
  isAgyBucket,
  parseTimeOfDayMinutes,
} from './quotaPacing.js';

export const MIN_INTERVAL_MS = 60_000;
export const MAX_INTERVAL_MS = 365 * 24 * 60 * 60_000;
export const DEFAULT_SHELL_TIMEOUT_MS = 5 * 60_000;
export const MIN_SHELL_TIMEOUT_MS = 1_000;
export const MAX_SHELL_TIMEOUT_MS = 30 * 60_000;
export const DEFAULT_ORCH_MAX_ISSUES = 1;
export const MAX_ORCH_MAX_ISSUES = 20;
export const MIN_PACED_DURATION_MS = 60_000;
export const MAX_PACED_DURATION_MS = 12 * 60 * 60_000;
export const MIN_EXPIRING_THRESHOLD_MS = 60_000;
export const MAX_EXPIRING_THRESHOLD_MS = 5 * 60 * 60_000;
export const MIN_GRACE_PERIOD_MS = 10_000;
export const MAX_GRACE_PERIOD_MS = 30 * 60_000;
export const MAX_PACED_BUCKETS = 10;
export const MAX_PACED_WINDOWS = 24;
export const MAX_CONCURRENT_LIMIT = 10;
const MAX_WINDOW_NAME_LEN = 80;
const MAX_NAME_LEN = 120;
const MAX_ISSUE_FILTER_ITEMS = 50;
const MAX_ISSUE_FILTER_STR_LEN = 100;
const MAX_EXCLUDE_NUMBERS = 200;
const MAX_PROMPT_TEMPLATE_LEN = 16_000;
export const MIN_NO_ISSUE_RETRY_MS = 60_000;
export const MAX_NO_ISSUE_RETRY_MS = 86_400_000;

const VALID_PERMISSION_MODES = new Set<ClaudePermissionMode>(['auto', 'bypassPermissions', 'plan']);
const VALID_EFFORTS = new Set<EffortLevel>(['low', 'medium', 'high', 'xhigh', 'max']);
const VALID_QUOTA_BUCKETS = new Set<string>(KNOWN_QUOTA_BUCKETS);
const UNSAFE_MODEL_RE = /[\s\x00-\x1f\x7f]/;

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

export function validateTrigger(
  raw: unknown,
  options?: { allowEmptyBuckets?: boolean },
): ValidationResult<ScheduleTrigger> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'trigger must be an object' };
  }
  const t = raw as Record<string, unknown>;
  switch (t.kind) {
    case 'at': {
      if (typeof t.runAt !== 'string' || !t.runAt.trim()) {
        return { ok: false, error: 'trigger.runAt must be a non-empty ISO timestamp string' };
      }
      const ms = Date.parse(t.runAt);
      if (!Number.isFinite(ms)) {
        return { ok: false, error: `Invalid trigger.runAt timestamp "${t.runAt}"` };
      }
      return { ok: true, value: { kind: 'at', runAt: new Date(ms).toISOString() } };
    }
    case 'interval': {
      if (typeof t.everyMs !== 'number' || !Number.isFinite(t.everyMs)) {
        return { ok: false, error: 'trigger.everyMs must be a finite number' };
      }
      if (t.everyMs < MIN_INTERVAL_MS) {
        return { ok: false, error: `trigger.everyMs must be at least ${MIN_INTERVAL_MS} ms (1 minute)` };
      }
      if (t.everyMs > MAX_INTERVAL_MS) {
        return { ok: false, error: `trigger.everyMs must not exceed ${MAX_INTERVAL_MS} ms` };
      }
      return { ok: true, value: { kind: 'interval', everyMs: Math.round(t.everyMs) } };
    }
    case 'cron': {
      if (typeof t.expression !== 'string' || !t.expression.trim()) {
        return { ok: false, error: 'trigger.expression must be a non-empty cron expression' };
      }
      const timezone =
        t.timezone === undefined
          ? undefined
          : typeof t.timezone === 'string' && t.timezone.trim()
            ? t.timezone.trim()
            : null;
      if (timezone === null) {
        return { ok: false, error: 'trigger.timezone must be a non-empty IANA timezone string' };
      }
      const cronErr = validateCronExpression(t.expression, timezone);
      if (cronErr) {
        return { ok: false, error: cronErr };
      }
      return {
        ok: true,
        value: {
          kind: 'cron',
          expression: t.expression.trim().replace(/\s+/g, ' '),
          ...(timezone ? { timezone } : {}),
        },
      };
    }
    case 'quota_ready': {
      if (typeof t.bucket !== 'string' || !t.bucket.trim()) {
        return { ok: false, error: 'trigger.bucket must be a non-empty string' };
      }
      const bucket = t.bucket.trim();
      if (!VALID_QUOTA_BUCKETS.has(bucket)) {
        return {
          ok: false,
          error: `Invalid trigger.bucket "${bucket}" (expected one of: ${KNOWN_QUOTA_BUCKETS.join(', ')})`,
        };
      }
      if (t.minFiveHourPct !== undefined) {
        if (
          typeof t.minFiveHourPct !== 'number' ||
          !Number.isFinite(t.minFiveHourPct) ||
          t.minFiveHourPct < 0 ||
          t.minFiveHourPct > 100
        ) {
          return { ok: false, error: 'trigger.minFiveHourPct must be a number between 0 and 100' };
        }
      }
      if (t.requireWeeklyAvailable !== undefined && typeof t.requireWeeklyAvailable !== 'boolean') {
        return { ok: false, error: 'trigger.requireWeeklyAvailable must be a boolean' };
      }
      if (t.waitForReset !== undefined && typeof t.waitForReset !== 'boolean') {
        return { ok: false, error: 'trigger.waitForReset must be a boolean' };
      }
      return {
        ok: true,
        value: {
          kind: 'quota_ready',
          bucket,
          ...(t.minFiveHourPct !== undefined ? { minFiveHourPct: t.minFiveHourPct } : {}),
          ...(t.requireWeeklyAvailable !== undefined
            ? { requireWeeklyAvailable: t.requireWeeklyAvailable }
            : {}),
          ...(t.waitForReset !== undefined ? { waitForReset: t.waitForReset } : {}),
        },
      };
    }
    case 'quota_paced': {
      const minBuckets = options?.allowEmptyBuckets ? 0 : 1;
      if (!Array.isArray(t.buckets) || t.buckets.length < minBuckets || t.buckets.length > MAX_PACED_BUCKETS) {
        return {
          ok: false,
          error: options?.allowEmptyBuckets
            ? `trigger.buckets must be an array of 0 to ${MAX_PACED_BUCKETS} entries`
            : `trigger.buckets must be a non-empty array of 1 to ${MAX_PACED_BUCKETS} entries`,
        };
      }
      const seenBuckets = new Set<string>();
      const buckets: QuotaPacedBucketConfig[] = [];
      for (let i = 0; i < t.buckets.length; i++) {
        const entry = t.buckets[i];
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
          return { ok: false, error: `trigger.buckets[${i}] must be an object` };
        }
        const b = entry as Record<string, unknown>;
        if (typeof b.bucket !== 'string' || !b.bucket.trim()) {
          return { ok: false, error: `trigger.buckets[${i}].bucket must be a non-empty string` };
        }
        const bucket = b.bucket.trim();
        if (!VALID_QUOTA_BUCKETS.has(bucket)) {
          return {
            ok: false,
            error: `Invalid trigger.buckets[${i}].bucket "${bucket}" (expected one of: ${KNOWN_QUOTA_BUCKETS.join(', ')})`,
          };
        }
        if (seenBuckets.has(bucket)) {
          return { ok: false, error: `Duplicate bucket "${bucket}" in trigger.buckets` };
        }
        seenBuckets.add(bucket);

        if (b.enabled !== undefined && typeof b.enabled !== 'boolean') {
          return { ok: false, error: `trigger.buckets[${i}].enabled must be a boolean` };
        }
        if (b.priority !== undefined) {
          if (typeof b.priority !== 'number' || !Number.isFinite(b.priority) || b.priority <= 0 || b.priority > 100) {
            return {
              ok: false,
              error: `trigger.buckets[${i}].priority must be a finite number in (0, 100]`,
            };
          }
        }
        if (b.maxConcurrent !== undefined) {
          if (
            typeof b.maxConcurrent !== 'number' ||
            !Number.isInteger(b.maxConcurrent) ||
            b.maxConcurrent < 1 ||
            b.maxConcurrent > MAX_CONCURRENT_LIMIT
          ) {
            return {
              ok: false,
              error: `trigger.buckets[${i}].maxConcurrent must be an integer between 1 and ${MAX_CONCURRENT_LIMIT}`,
            };
          }
          if (isAgyBucket(bucket) && b.maxConcurrent > 1) {
            return {
              ok: false,
              error: `trigger.buckets[${i}].maxConcurrent must be 1 for agy bucket "${bucket}"`,
            };
          }
        }
        let model: string | undefined;
        if (b.model !== undefined) {
          if (typeof b.model !== 'string' || !b.model.trim()) {
            return { ok: false, error: `trigger.buckets[${i}].model must be a non-empty string` };
          }
          model = b.model.trim();
          if (model.startsWith('-') || UNSAFE_MODEL_RE.test(model)) {
            return {
              ok: false,
              error: `trigger.buckets[${i}].model must not start with "-" or contain whitespace or control characters`,
            };
          }
        }
        let effort: EffortLevel | undefined;
        if (b.effort !== undefined) {
          if (typeof b.effort !== 'string' || !VALID_EFFORTS.has(b.effort.trim() as EffortLevel)) {
            return {
              ok: false,
              error: `Invalid trigger.buckets[${i}].effort "${String(b.effort)}"`,
            };
          }
          effort = b.effort.trim() as EffortLevel;
        }
        buckets.push({
          bucket,
          ...(b.enabled !== undefined ? { enabled: b.enabled } : {}),
          ...(b.priority !== undefined ? { priority: b.priority } : {}),
          ...(b.maxConcurrent !== undefined ? { maxConcurrent: b.maxConcurrent } : {}),
          ...(model !== undefined ? { model } : {}),
          ...(effort !== undefined ? { effort } : {}),
        });
      }

      let timezone: string | undefined;
      if (t.timezone !== undefined) {
        if (typeof t.timezone !== 'string' || !t.timezone.trim() || !isValidTimezone(t.timezone.trim())) {
          return { ok: false, error: 'trigger.timezone must be a valid IANA timezone string' };
        }
        timezone = t.timezone.trim();
      }

      let windows: QuotaPacedTimeWindow[] | undefined;
      if (t.windows !== undefined) {
        if (!Array.isArray(t.windows) || t.windows.length > MAX_PACED_WINDOWS) {
          return {
            ok: false,
            error: `trigger.windows must be an array of at most ${MAX_PACED_WINDOWS} entries`,
          };
        }
        windows = [];
        for (let i = 0; i < t.windows.length; i++) {
          const entry = t.windows[i];
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
            return { ok: false, error: `trigger.windows[${i}] must be an object` };
          }
          const w = entry as Record<string, unknown>;
          if (typeof w.startTime !== 'string' || parseTimeOfDayMinutes(w.startTime) === null) {
            return { ok: false, error: `trigger.windows[${i}].startTime must be a valid HH:MM time` };
          }
          if (typeof w.endTime !== 'string' || parseTimeOfDayMinutes(w.endTime) === null) {
            return { ok: false, error: `trigger.windows[${i}].endTime must be a valid HH:MM time` };
          }
          if (
            typeof w.minFiveHourPct !== 'number' ||
            !Number.isFinite(w.minFiveHourPct) ||
            w.minFiveHourPct < 0 ||
            w.minFiveHourPct > 100
          ) {
            return {
              ok: false,
              error: `trigger.windows[${i}].minFiveHourPct must be a number between 0 and 100`,
            };
          }
          if (w.minWeeklyPct !== undefined) {
            if (
              typeof w.minWeeklyPct !== 'number' ||
              !Number.isFinite(w.minWeeklyPct) ||
              w.minWeeklyPct < 0 ||
              w.minWeeklyPct > 100
            ) {
              return {
                ok: false,
                error: `trigger.windows[${i}].minWeeklyPct must be a number between 0 and 100`,
              };
            }
          }
          let days: number[] | undefined;
          if (w.days !== undefined) {
            if (!Array.isArray(w.days)) {
              return { ok: false, error: `trigger.windows[${i}].days must be an array of integers 0..6` };
            }
            const seenDays = new Set<number>();
            for (const d of w.days) {
              if (typeof d !== 'number' || !Number.isInteger(d) || d < 0 || d > 6) {
                return { ok: false, error: `trigger.windows[${i}].days entries must be integers between 0 and 6` };
              }
              if (seenDays.has(d)) {
                return { ok: false, error: `trigger.windows[${i}].days must not contain duplicate values` };
              }
              seenDays.add(d);
            }
            days = [...seenDays];
          }
          if (w.allowRun !== undefined && typeof w.allowRun !== 'boolean') {
            return { ok: false, error: `trigger.windows[${i}].allowRun must be a boolean` };
          }
          if (w.allowExpiringSurplus !== undefined && typeof w.allowExpiringSurplus !== 'boolean') {
            return { ok: false, error: `trigger.windows[${i}].allowExpiringSurplus must be a boolean` };
          }
          if (w.expiringThresholdMs !== undefined) {
            if (
              typeof w.expiringThresholdMs !== 'number' ||
              !Number.isFinite(w.expiringThresholdMs) ||
              w.expiringThresholdMs < MIN_EXPIRING_THRESHOLD_MS ||
              w.expiringThresholdMs > MAX_EXPIRING_THRESHOLD_MS
            ) {
              return {
                ok: false,
                error: `trigger.windows[${i}].expiringThresholdMs must be between ${MIN_EXPIRING_THRESHOLD_MS} and ${MAX_EXPIRING_THRESHOLD_MS} ms`,
              };
            }
          }
          if (w.maxDurationMs !== undefined) {
            if (
              typeof w.maxDurationMs !== 'number' ||
              !Number.isFinite(w.maxDurationMs) ||
              w.maxDurationMs < MIN_PACED_DURATION_MS ||
              w.maxDurationMs > MAX_PACED_DURATION_MS
            ) {
              return {
                ok: false,
                error: `trigger.windows[${i}].maxDurationMs must be between ${MIN_PACED_DURATION_MS} and ${MAX_PACED_DURATION_MS} ms`,
              };
            }
          }
          let name: string | undefined;
          if (w.name !== undefined) {
            if (typeof w.name !== 'string' || w.name.length > MAX_WINDOW_NAME_LEN) {
              return {
                ok: false,
                error: `trigger.windows[${i}].name must be a string of at most ${MAX_WINDOW_NAME_LEN} characters`,
              };
            }
            name = w.name;
          }
          windows.push({
            startTime: w.startTime.trim(),
            endTime: w.endTime.trim(),
            minFiveHourPct: w.minFiveHourPct,
            ...(name !== undefined ? { name } : {}),
            ...(days !== undefined ? { days } : {}),
            ...(w.minWeeklyPct !== undefined ? { minWeeklyPct: w.minWeeklyPct } : {}),
            ...(w.allowRun !== undefined ? { allowRun: w.allowRun } : {}),
            ...(w.allowExpiringSurplus !== undefined ? { allowExpiringSurplus: w.allowExpiringSurplus } : {}),
            ...(w.expiringThresholdMs !== undefined
              ? { expiringThresholdMs: Math.round(w.expiringThresholdMs) }
              : {}),
            ...(w.maxDurationMs !== undefined ? { maxDurationMs: Math.round(w.maxDurationMs) } : {}),
          });
        }
      }

      if (t.minDurationMs !== undefined) {
        if (
          typeof t.minDurationMs !== 'number' ||
          !Number.isFinite(t.minDurationMs) ||
          t.minDurationMs < MIN_PACED_DURATION_MS ||
          t.minDurationMs > MAX_PACED_DURATION_MS
        ) {
          return {
            ok: false,
            error: `trigger.minDurationMs must be between ${MIN_PACED_DURATION_MS} and ${MAX_PACED_DURATION_MS} ms`,
          };
        }
      }
      if (t.maxDurationMs !== undefined) {
        if (
          typeof t.maxDurationMs !== 'number' ||
          !Number.isFinite(t.maxDurationMs) ||
          t.maxDurationMs < MIN_PACED_DURATION_MS ||
          t.maxDurationMs > MAX_PACED_DURATION_MS
        ) {
          return {
            ok: false,
            error: `trigger.maxDurationMs must be between ${MIN_PACED_DURATION_MS} and ${MAX_PACED_DURATION_MS} ms`,
          };
        }
      }
      const effMin = t.minDurationMs !== undefined ? Math.round(t.minDurationMs) : DEFAULT_MIN_DURATION_MS;
      const effMax = t.maxDurationMs !== undefined ? Math.round(t.maxDurationMs) : DEFAULT_MAX_DURATION_MS;
      if (effMin > effMax) {
        return { ok: false, error: 'trigger.minDurationMs must not exceed trigger.maxDurationMs' };
      }

      if (t.gracePeriodMs !== undefined) {
        if (
          typeof t.gracePeriodMs !== 'number' ||
          !Number.isFinite(t.gracePeriodMs) ||
          t.gracePeriodMs < MIN_GRACE_PERIOD_MS ||
          t.gracePeriodMs > MAX_GRACE_PERIOD_MS
        ) {
          return {
            ok: false,
            error: `trigger.gracePeriodMs must be between ${MIN_GRACE_PERIOD_MS} and ${MAX_GRACE_PERIOD_MS} ms`,
          };
        }
      }
      if (t.maxConcurrentGlobal !== undefined) {
        if (
          typeof t.maxConcurrentGlobal !== 'number' ||
          !Number.isInteger(t.maxConcurrentGlobal) ||
          t.maxConcurrentGlobal < 1 ||
          t.maxConcurrentGlobal > MAX_CONCURRENT_LIMIT
        ) {
          return {
            ok: false,
            error: `trigger.maxConcurrentGlobal must be an integer between 1 and ${MAX_CONCURRENT_LIMIT}`,
          };
        }
      }

      return {
        ok: true,
        value: {
          kind: 'quota_paced',
          buckets,
          ...(timezone !== undefined ? { timezone } : {}),
          ...(windows !== undefined ? { windows } : {}),
          ...(t.minDurationMs !== undefined ? { minDurationMs: Math.round(t.minDurationMs) } : {}),
          ...(t.maxDurationMs !== undefined ? { maxDurationMs: Math.round(t.maxDurationMs) } : {}),
          ...(t.gracePeriodMs !== undefined ? { gracePeriodMs: Math.round(t.gracePeriodMs) } : {}),
          ...(t.maxConcurrentGlobal !== undefined ? { maxConcurrentGlobal: t.maxConcurrentGlobal } : {}),
        },
      };
    }
    default:
      return { ok: false, error: 'trigger.kind must be one of: at, interval, cron, quota_ready, quota_paced' };
  }
}

export function validateIssueWorkerConfig(
  raw: unknown,
): ValidationResult<ScheduleIssueWorkerConfig> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'action.issueWorker must be an object' };
  }
  const w = raw as Record<string, unknown>;
  const out: ScheduleIssueWorkerConfig = {};

  if (w.enabled !== undefined) {
    if (typeof w.enabled !== 'boolean') {
      return { ok: false, error: 'action.issueWorker.enabled must be a boolean' };
    }
    out.enabled = w.enabled;
  }

  if (w.repo !== undefined) {
    if (typeof w.repo !== 'string') {
      return { ok: false, error: 'action.issueWorker.repo must be a string in "owner/name" format' };
    }
    const repo = w.repo.trim();
    if (!repo || repo.startsWith('-') || !GH_REPO_REGEX.test(repo)) {
      return { ok: false, error: 'action.issueWorker.repo must match "owner/name"' };
    }
    out.repo = repo;
  }

  for (const field of ['includeLabels', 'excludeLabels', 'excludeKeywords'] as const) {
    if (w[field] !== undefined) {
      if (!Array.isArray(w[field]) || w[field].length > MAX_ISSUE_FILTER_ITEMS) {
        return {
          ok: false,
          error: `action.issueWorker.${field} must be an array of at most ${MAX_ISSUE_FILTER_ITEMS} strings`,
        };
      }
      const list: string[] = [];
      for (let i = 0; i < w[field].length; i++) {
        const entry = w[field][i];
        if (typeof entry !== 'string') {
          return { ok: false, error: `action.issueWorker.${field}[${i}] must be a non-empty string` };
        }
        const trimmed = entry.trim();
        if (!trimmed || trimmed.length > MAX_ISSUE_FILTER_STR_LEN) {
          return {
            ok: false,
            error: `action.issueWorker.${field}[${i}] must be 1..${MAX_ISSUE_FILTER_STR_LEN} characters`,
          };
        }
        list.push(trimmed);
      }
      out[field] = list;
    }
  }

  if (w.excludeNumbers !== undefined) {
    if (!Array.isArray(w.excludeNumbers) || w.excludeNumbers.length > MAX_EXCLUDE_NUMBERS) {
      return {
        ok: false,
        error: `action.issueWorker.excludeNumbers must be an array of at most ${MAX_EXCLUDE_NUMBERS} integers`,
      };
    }
    const nums: number[] = [];
    for (let i = 0; i < w.excludeNumbers.length; i++) {
      const n = w.excludeNumbers[i];
      if (typeof n !== 'number' || !Number.isSafeInteger(n) || n <= 0) {
        return {
          ok: false,
          error: `action.issueWorker.excludeNumbers[${i}] must be a positive safe integer`,
        };
      }
      nums.push(n);
    }
    out.excludeNumbers = nums;
  }

  if (w.assignee !== undefined) {
    if (typeof w.assignee !== 'string') {
      return { ok: false, error: 'action.issueWorker.assignee must be a non-empty string' };
    }
    const assignee = w.assignee.trim();
    if (!assignee || assignee.length > MAX_ISSUE_FILTER_STR_LEN || assignee.startsWith('-')) {
      return {
        ok: false,
        error: `action.issueWorker.assignee must be 1..${MAX_ISSUE_FILTER_STR_LEN} characters and not start with "-"`,
      };
    }
    out.assignee = assignee;
  }

  if (w.milestone !== undefined) {
    if (typeof w.milestone !== 'string') {
      return { ok: false, error: 'action.issueWorker.milestone must be a non-empty string' };
    }
    const milestone = w.milestone.trim();
    if (!milestone || milestone.length > MAX_ISSUE_FILTER_STR_LEN) {
      return {
        ok: false,
        error: `action.issueWorker.milestone must be 1..${MAX_ISSUE_FILTER_STR_LEN} characters`,
      };
    }
    out.milestone = milestone;
  }

  if (w.order !== undefined) {
    if (w.order !== 'oldest' && w.order !== 'newest') {
      return { ok: false, error: 'action.issueWorker.order must be "oldest" or "newest"' };
    }
    out.order = w.order;
  }

  if (w.skipWithOpenPr !== undefined) {
    if (typeof w.skipWithOpenPr !== 'boolean') {
      return { ok: false, error: 'action.issueWorker.skipWithOpenPr must be a boolean' };
    }
    out.skipWithOpenPr = w.skipWithOpenPr;
  }

  if (w.promptTemplate !== undefined) {
    if (typeof w.promptTemplate !== 'string' || w.promptTemplate.length > MAX_PROMPT_TEMPLATE_LEN) {
      return {
        ok: false,
        error: `action.issueWorker.promptTemplate must be a string of at most ${MAX_PROMPT_TEMPLATE_LEN} characters`,
      };
    }
    out.promptTemplate = w.promptTemplate;
  }

  if (w.noIssueRetryMs !== undefined) {
    if (
      typeof w.noIssueRetryMs !== 'number' ||
      !Number.isFinite(w.noIssueRetryMs) ||
      w.noIssueRetryMs < MIN_NO_ISSUE_RETRY_MS ||
      w.noIssueRetryMs > MAX_NO_ISSUE_RETRY_MS
    ) {
      return {
        ok: false,
        error: `action.issueWorker.noIssueRetryMs must be between ${MIN_NO_ISSUE_RETRY_MS} and ${MAX_NO_ISSUE_RETRY_MS} ms`,
      };
    }
    out.noIssueRetryMs = Math.round(w.noIssueRetryMs);
  }

  if (w.issues !== undefined) {
    if (typeof w.issues !== 'boolean') {
      return { ok: false, error: 'action.issueWorker.issues must be a boolean' };
    }
    out.issues = w.issues;
  }

  if (w.pullRequests !== undefined) {
    const raw = w.pullRequests;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, error: 'action.issueWorker.pullRequests must be an object' };
    }
    const prs: NonNullable<ScheduleIssueWorkerConfig['pullRequests']> = {};
    for (const field of ['dependabot', 'own', 'others', 'autoMerge'] as const) {
      const value = (raw as Record<string, unknown>)[field];
      if (value === undefined) continue;
      if (typeof value !== 'boolean') {
        return { ok: false, error: `action.issueWorker.pullRequests.${field} must be a boolean` };
      }
      prs[field] = value;
    }
    out.pullRequests = prs;
  }

  if (out.issues === false && !hasPullRequestSources(out)) {
    return {
      ok: false,
      error: 'action.issueWorker must enable issues or at least one pull request source',
    };
  }

  return { ok: true, value: out };
}

function unsupportedExternalGithub(a: Record<string, unknown>, kind: 'shell' | 'orch'): string | null {
  const value = a.requireApprovalForExternalGithub;
  if (value === undefined || value === false) return null;
  return value === true
    ? `action.requireApprovalForExternalGithub is not supported for ${kind} schedules`
    : 'action.requireApprovalForExternalGithub must be a boolean';
}

export function validateAction(raw: unknown): ValidationResult<ScheduleAction> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'action must be an object' };
  }
  const a = raw as Record<string, unknown>;
  switch (a.kind) {
    case 'new_session': {
      if (typeof a.cwd !== 'string' || !a.cwd.trim()) {
        return { ok: false, error: 'action.cwd must be a non-empty string' };
      }
      if (typeof a.agent !== 'string' || !isAgentType(a.agent)) {
        return { ok: false, error: `Invalid action.agent "${String(a.agent)}"` };
      }
      let issueWorker: ScheduleIssueWorkerConfig | undefined;
      if (a.issueWorker !== undefined) {
        const iw = validateIssueWorkerConfig(a.issueWorker);
        if (!iw.ok) return iw;
        issueWorker = iw.value;
      }
      const issueWorkerEnabled = issueWorker !== undefined && issueWorker.enabled !== false;
      let prompt: string;
      if (issueWorkerEnabled) {
        if (a.prompt === undefined) {
          prompt = '';
        } else if (typeof a.prompt !== 'string') {
          return { ok: false, error: 'action.prompt must be a string' };
        } else {
          prompt = a.prompt;
        }
      } else {
        if (typeof a.prompt !== 'string' || !a.prompt.trim()) {
          return { ok: false, error: 'action.prompt must be a non-empty string' };
        }
        prompt = a.prompt;
      }
      if (a.model !== undefined) {
        if (typeof a.model !== 'string' || !a.model.trim()) {
          return { ok: false, error: 'action.model must be a non-empty string' };
        }
        const trimmedModel = a.model.trim();
        if (trimmedModel.startsWith('-') || UNSAFE_MODEL_RE.test(trimmedModel)) {
          return {
            ok: false,
            error: 'action.model must not start with "-" or contain whitespace or control characters',
          };
        }
      }
      if (
        a.effort !== undefined &&
        (typeof a.effort !== 'string' || !VALID_EFFORTS.has(a.effort as EffortLevel))
      ) {
        return { ok: false, error: `Invalid action.effort "${String(a.effort)}"` };
      }
      if (
        a.permissionMode !== undefined &&
        (typeof a.permissionMode !== 'string' ||
          !VALID_PERMISSION_MODES.has(a.permissionMode as ClaudePermissionMode))
      ) {
        return { ok: false, error: `Invalid action.permissionMode "${String(a.permissionMode)}"` };
      }
      if (a.billingMode !== undefined) {
        if (!(NATIVE_BILLING_MODES as readonly unknown[]).includes(a.billingMode)) {
          return { ok: false, error: `Invalid action.billingMode "${String(a.billingMode)}"` };
        }
        if (a.agent !== 'native') {
          return { ok: false, error: 'action.billingMode is only supported when action.agent is "native"' };
        }
      }
      for (const flag of [
        'safeMode',
        'worktree',
        'browserTools',
        'disableSkills',
        'requireApprovalForExternalGithub',
      ] as const) {
        if (a[flag] !== undefined && typeof a[flag] !== 'boolean') {
          return { ok: false, error: `action.${flag} must be a boolean` };
        }
      }
      return {
        ok: true,
        value: {
          kind: 'new_session',
          cwd: a.cwd.trim(),
          agent: a.agent as AgentType,
          prompt,
          ...(typeof a.model === 'string' ? { model: a.model.trim() } : {}),
          ...(a.effort !== undefined ? { effort: a.effort as EffortLevel } : {}),
          ...(a.permissionMode !== undefined
            ? { permissionMode: a.permissionMode as ClaudePermissionMode }
            : {}),
          ...(a.safeMode !== undefined ? { safeMode: a.safeMode as boolean } : {}),
          ...(a.worktree !== undefined ? { worktree: a.worktree as boolean } : {}),
          ...(a.browserTools !== undefined ? { browserTools: a.browserTools as boolean } : {}),
          ...(a.disableSkills !== undefined ? { disableSkills: a.disableSkills as boolean } : {}),
          ...(a.billingMode !== undefined ? { billingMode: a.billingMode as NativeBillingMode } : {}),
          ...(issueWorker !== undefined ? { issueWorker } : {}),
          ...(a.requireApprovalForExternalGithub !== undefined
            ? { requireApprovalForExternalGithub: a.requireApprovalForExternalGithub as boolean }
            : {}),
        },
      };
    }
    case 'follow_up': {
      if (typeof a.sessionId !== 'string' || !a.sessionId.trim()) {
        return { ok: false, error: 'action.sessionId must be a non-empty string' };
      }
      if (typeof a.prompt !== 'string' || !a.prompt.trim()) {
        return { ok: false, error: 'action.prompt must be a non-empty string' };
      }
      if (
        a.requireApprovalForExternalGithub !== undefined &&
        typeof a.requireApprovalForExternalGithub !== 'boolean'
      ) {
        return { ok: false, error: 'action.requireApprovalForExternalGithub must be a boolean' };
      }
      return {
        ok: true,
        value: {
          kind: 'follow_up',
          sessionId: a.sessionId.trim(),
          prompt: a.prompt,
          ...(a.requireApprovalForExternalGithub !== undefined
            ? { requireApprovalForExternalGithub: a.requireApprovalForExternalGithub }
            : {}),
        },
      };
    }
    case 'shell': {
      const unsupported = unsupportedExternalGithub(a, 'shell');
      if (unsupported) return { ok: false, error: unsupported };
      if (typeof a.cwd !== 'string' || !a.cwd.trim()) {
        return { ok: false, error: 'action.cwd must be a non-empty string' };
      }
      if (typeof a.command !== 'string' || !a.command.trim()) {
        return { ok: false, error: 'action.command must be a non-empty string' };
      }
      if (a.timeoutMs !== undefined) {
        if (
          typeof a.timeoutMs !== 'number' ||
          !Number.isFinite(a.timeoutMs) ||
          a.timeoutMs < MIN_SHELL_TIMEOUT_MS ||
          a.timeoutMs > MAX_SHELL_TIMEOUT_MS
        ) {
          return {
            ok: false,
            error: `action.timeoutMs must be between ${MIN_SHELL_TIMEOUT_MS} and ${MAX_SHELL_TIMEOUT_MS} ms`,
          };
        }
      }
      return {
        ok: true,
        value: {
          kind: 'shell',
          cwd: a.cwd.trim(),
          command: a.command,
          ...(a.timeoutMs !== undefined ? { timeoutMs: Math.round(a.timeoutMs) } : {}),
        },
      };
    }
    case 'orch': {
      const unsupported = unsupportedExternalGithub(a, 'orch');
      if (unsupported) return { ok: false, error: unsupported };
      if (typeof a.cwd !== 'string' || !a.cwd.trim()) {
        return { ok: false, error: 'action.cwd must be a non-empty string' };
      }
      if (a.maxIssues !== undefined) {
        if (
          typeof a.maxIssues !== 'number' ||
          !Number.isFinite(a.maxIssues) ||
          !Number.isInteger(a.maxIssues) ||
          a.maxIssues < 1 ||
          a.maxIssues > MAX_ORCH_MAX_ISSUES
        ) {
          return {
            ok: false,
            error: `action.maxIssues must be an integer between 1 and ${MAX_ORCH_MAX_ISSUES}`,
          };
        }
      }
      return {
        ok: true,
        value: {
          kind: 'orch',
          cwd: a.cwd.trim(),
          ...(a.maxIssues !== undefined ? { maxIssues: a.maxIssues } : {}),
        },
      };
    }
    default:
      return { ok: false, error: 'action.kind must be one of: new_session, follow_up, shell, orch' };
  }
}

export function validateMissedPolicy(raw: unknown): ValidationResult<ScheduleMissedPolicy> {
  if (raw === 'skip' || raw === 'run_now') return { ok: true, value: raw };
  return { ok: false, error: 'missedPolicy must be "skip" or "run_now"' };
}

export function validateQuotaPacedAction(
  trigger: ScheduleTrigger,
  action: ScheduleAction,
): ValidationResult<void> {
  if (trigger.kind === 'quota_paced' && action.kind !== 'new_session' && action.kind !== 'orch') {
    return {
      ok: false,
      error: 'action.kind must be "new_session" or "orch" when trigger.kind is "quota_paced"',
    };
  }
  if (trigger.kind === 'quota_paced' && trigger.buckets.length === 0 && action.kind !== 'orch') {
    return {
      ok: false,
      error: 'trigger.buckets must be non-empty when action.kind is not "orch"',
    };
  }
  if (isIssueWorkerEnabled(action) && trigger.kind !== 'quota_paced') {
    return {
      ok: false,
      error: 'action.issueWorker is only supported when trigger.kind is "quota_paced"',
    };
  }
  return { ok: true, value: undefined };
}

function isRawOrchAction(rawAction: unknown): boolean {
  return (
    !!rawAction &&
    typeof rawAction === 'object' &&
    !Array.isArray(rawAction) &&
    (rawAction as Record<string, unknown>).kind === 'orch'
  );
}

export function validateCreateScheduleRequest(raw: unknown): ValidationResult<CreateScheduleRequest> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Request body must be an object' };
  }
  const r = raw as Record<string, unknown>;
  if (typeof r.name !== 'string' || !r.name.trim()) {
    return { ok: false, error: 'name must be a non-empty string' };
  }
  if (r.name.trim().length > MAX_NAME_LEN) {
    return { ok: false, error: `name must not exceed ${MAX_NAME_LEN} characters` };
  }
  const trigger = validateTrigger(r.trigger, { allowEmptyBuckets: isRawOrchAction(r.action) });
  if (!trigger.ok) return trigger;
  const action = validateAction(r.action);
  if (!action.ok) return action;
  const compat = validateQuotaPacedAction(trigger.value, action.value);
  if (!compat.ok) return compat;
  let missedPolicy: ScheduleMissedPolicy = 'skip';
  if (r.missedPolicy !== undefined) {
    const mp = validateMissedPolicy(r.missedPolicy);
    if (!mp.ok) return mp;
    missedPolicy = mp.value;
  }
  return {
    ok: true,
    value: {
      name: r.name.trim(),
      trigger: trigger.value,
      action: action.value,
      missedPolicy,
    },
  };
}

export function validateUpdateScheduleRequest(
  raw: unknown,
  options?: { allowEmptyBuckets?: boolean },
): ValidationResult<UpdateScheduleRequest> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Request body must be an object' };
  }
  const r = raw as Record<string, unknown>;
  const out: UpdateScheduleRequest = {};
  if (r.name !== undefined) {
    if (typeof r.name !== 'string' || !r.name.trim()) {
      return { ok: false, error: 'name must be a non-empty string' };
    }
    if (r.name.trim().length > MAX_NAME_LEN) {
      return { ok: false, error: `name must not exceed ${MAX_NAME_LEN} characters` };
    }
    out.name = r.name.trim();
  }
  if (r.trigger !== undefined) {
    const allowEmptyBuckets =
      r.action !== undefined ? isRawOrchAction(r.action) : Boolean(options?.allowEmptyBuckets);
    const trigger = validateTrigger(r.trigger, { allowEmptyBuckets });
    if (!trigger.ok) return trigger;
    out.trigger = trigger.value;
  }
  if (r.action !== undefined) {
    const action = validateAction(r.action);
    if (!action.ok) return action;
    out.action = action.value;
  }
  if (r.missedPolicy !== undefined) {
    const mp = validateMissedPolicy(r.missedPolicy);
    if (!mp.ok) return mp;
    out.missedPolicy = mp.value;
  }
  if (Object.keys(out).length === 0) {
    return { ok: false, error: 'Update request must include at least one field' };
  }
  if (out.trigger && out.action) {
    const compat = validateQuotaPacedAction(out.trigger, out.action);
    if (!compat.ok) return compat;
  }
  return { ok: true, value: out };
}
