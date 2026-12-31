import {
  KNOWN_QUOTA_BUCKETS,
  type AgentQuota,
  type AgentType,
  type HeldIssue,
  type OrchRunOutcome,
  type QuotaBucketId,
  type QuotaPacedDecision,
  type QuotaPacedTimeWindow,
  type QuotaResponse,
  type ScheduleAction,
  type ScheduleJob,
  type ScheduleJobStatus,
  type ScheduleRun,
  ScheduleRunStatus,
  type ScheduleTrigger,
} from '@tillr/shared';
import { agentMeta } from '../agents';

export const ACTIVE_SCHEDULE_STATUSES: ReadonlySet<ScheduleJobStatus> = new Set([
  'scheduled',
  'waiting_quota',
  'running',
]);

export const HISTORY_SCHEDULE_STATUSES: ReadonlySet<ScheduleJobStatus> = new Set([
  'completed',
  'failed',
  'cancelled',
]);

export function isActiveScheduleStatus(status: ScheduleJobStatus): boolean {
  return ACTIVE_SCHEDULE_STATUSES.has(status);
}

export function isHistoryScheduleStatus(status: ScheduleJobStatus): boolean {
  return HISTORY_SCHEDULE_STATUSES.has(status);
}

export function canTogglePauseSchedule(status: ScheduleJobStatus): boolean {
  return status === 'paused' || status === 'scheduled' || status === 'waiting_quota';
}

export function scheduleStatusLabel(status: ScheduleJobStatus | ScheduleRunStatus): string {
  switch (status) {
    case 'scheduled':
      return 'Scheduled';
    case 'waiting_quota':
      return 'Waiting quota';
    case 'running':
      return 'Running';
    case 'completed':
      return 'Completed';
    case 'failed':
      return 'Failed';
    case 'paused':
      return 'Paused';
    case 'cancelled':
      return 'Cancelled';
  }
}

export function scheduleStatusDotClass(status: ScheduleJobStatus | ScheduleRunStatus): string {
  switch (status) {
    case 'running':
      return 'bg-success animate-pulse';
    case 'scheduled':
      return 'bg-(--text-color-muted)';
    case 'waiting_quota':
      return 'bg-warning';
    case 'completed':
      return 'bg-success';
    case 'failed':
      return 'bg-danger';
    case 'paused':
      return 'bg-(--text-color-dim)';
    case 'cancelled':
      return 'bg-(--border-color-strong)';
  }
}

export const DAY_NIGHT_WINDOWS: readonly QuotaPacedTimeWindow[] = [
  {
    name: 'Interactive',
    startTime: '09:00',
    endTime: '20:00',
    minFiveHourPct: 35,
    allowRun: true,
    allowExpiringSurplus: true,
  },
  {
    name: 'Off-peak',
    startTime: '20:00',
    endTime: '09:00',
    minFiveHourPct: 10,
    allowRun: true,
    allowExpiringSurplus: true,
  },
];

export function isIssueWorkerActionEnabled(action: ScheduleAction): boolean {
  return (
    action.kind === 'new_session' &&
    Boolean(action.issueWorker) &&
    action.issueWorker?.enabled !== false
  );
}

export const NO_ELIGIBLE_ISSUES_CODE = 'no_eligible_issues';
export const UNPUBLISHED_WORK_CONFIRM_CODE = 'unpublished_work_confirmation_required';

export function isUnpublishedWorkConfirmError(err: unknown): boolean {
  const e = err as { code?: string } | undefined;
  return e?.code === UNPUBLISHED_WORK_CONFIRM_CODE;
}

export function formatHeldIssueReason(
  item: Pick<HeldIssue, 'reason' | 'hasUnpublishedWork'> & { runStatus?: HeldIssue['runStatus'] },
): string {
  switch (item.reason) {
    case 'in_progress':
      return 'Run in progress';
    case 'completed_worktree':
      return item.hasUnpublishedWork
        ? 'Completed run — worktree has uncommitted or unpushed changes'
        : 'Worktree still on disk';
    case 'unpublished_work':
      return item.runStatus === 'cancelled'
        ? 'Cancelled run — worktree has uncommitted or unpushed changes'
        : 'Failed run — worktree has uncommitted or unpushed changes';
    case 'live_chat':
      return 'Completed run — chat is still active';
  }
}

export function heldIssueDotClass(
  item: Pick<HeldIssue, 'reason' | 'hasUnpublishedWork'>,
): string {
  switch (item.reason) {
    case 'in_progress':
      return 'before:bg-success';
    case 'unpublished_work':
      return 'before:bg-danger';
    case 'completed_worktree':
      return 'before:bg-warning';
    case 'live_chat':
      return 'before:bg-warning';
  }
}

export function formatHeldIssueMeta(
  item: Pick<HeldIssue, 'reason' | 'runStatus' | 'startedAt' | 'finishedAt' | 'jobId' | 'jobName'>,
  currentJobId: string,
  now = Date.now(),
): string {
  const isRunning = item.reason === 'in_progress' || item.runStatus === 'running';
  const verb = isRunning
    ? 'Started'
    : item.runStatus === 'failed'
      ? 'Failed'
      : item.runStatus === 'cancelled'
        ? 'Cancelled'
        : 'Completed';
  const ts = isRunning ? item.startedAt : (item.finishedAt ?? item.startedAt);
  const rel =
    typeof ts === 'number' && Number.isFinite(ts)
      ? formatRelativeTimeFromNow(new Date(ts).toISOString(), now)
      : '';
  const parts: string[] = [rel ? `${verb} ${rel}` : verb];
  if (item.jobId !== currentJobId && item.jobName) {
    parts.push(`via ${item.jobName}`);
  }
  return parts.join(' · ');
}

/** Rewrites daemon-internal failure strings into plain language; unknown text passes through. */
export function humanizeLastError(raw: string): string {
  switch (raw.trim()) {
    case 'Session stopped before completing turn':
    case 'The session ended before the run finished':
      return 'The session ended before the run finished.';
    case 'Session turn interrupted':
      return 'The session was interrupted before the run finished.';
    case 'Session removed while running':
      return 'The session was removed while the run was in progress.';
    default:
      return raw;
  }
}

export interface ActionFeedback {
  /** `info` is a benign outcome (e.g. nothing eligible to run); `error` is a real failure. */
  kind: 'info' | 'error';
  message: string;
}

/** Classifies a failed schedule action so benign preflight skips are not styled as errors. */
export function describeActionFailure(err: unknown, fallback: string): ActionFeedback {
  const e = err as { message?: string; code?: string; detail?: string } | undefined;
  const message = e?.message?.trim() || fallback;
  if (e?.code === NO_ELIGIBLE_ISSUES_CODE) {
    return {
      kind: 'info',
      message: e.detail ? `${message}. Skipped: ${e.detail}.` : `${message}.`,
    };
  }
  return { kind: 'error', message };
}

export function formatDurationMinutes(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0m';
  return `${Math.round(ms / 60_000)}m`;
}

export function formatWakeupReason(
  reason?: QuotaPacedDecision['nextWakeupReason'],
): string {
  switch (reason) {
    case 'quota_reset':
      return 'quota reset';
    case 'window_transition':
      return 'window transition';
    case 'concurrency_wait':
      return 'concurrency wait';
    case 'poll_fallback':
      return 'poll';
    default:
      return '';
  }
}

export function parseCommaList(input: string): string[] {
  return input
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function parseIssueNumberList(input: string): number[] {
  const seen = new Set<number>();
  const result: number[] = [];
  for (const part of input.split(',')) {
    const cleaned = part.trim().replace(/^#/, '');
    if (!cleaned || !/^\d+$/.test(cleaned)) continue;
    const n = Number(cleaned);
    if (Number.isSafeInteger(n) && n > 0 && !seen.has(n)) {
      seen.add(n);
      result.push(n);
    }
  }
  return result;
}

export function defaultBrowserTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

export function agentForQuotaBucket(bucket: QuotaBucketId): AgentType {
  return bucket === 'claude' ? 'claude' : 'agy';
}

/** `w 14% · resets 2d 11h · pace 0.40x`; unknown parts are omitted. */
export function formatCandidateWeekly(
  cand: Pick<
    QuotaPacedDecision['candidates'][number],
    'weeklyRemaining' | 'weeklyResetsAt' | 'weeklyPaceRatio'
  >,
  now = Date.now(),
): string {
  const parts: string[] = [];
  if (typeof cand.weeklyRemaining === 'number') {
    parts.push(`week ${Math.round(cand.weeklyRemaining)}%`);
  }
  const leftMs = cand.weeklyResetsAt ? Date.parse(cand.weeklyResetsAt) - now : NaN;
  if (leftMs > 0) {
    const totalMin = Math.floor(leftMs / 60_000);
    const days = Math.floor(totalMin / 1440);
    const hours = Math.floor((totalMin % 1440) / 60);
    const minutes = totalMin % 60;
    parts.push(
      `resets ${days > 0 ? `${days}d ${hours}h` : hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`}`,
    );
  }
  if (typeof cand.weeklyPaceRatio === 'number') {
    parts.push(`pace ${cand.weeklyPaceRatio.toFixed(2)}x`);
  }
  return parts.join(' · ');
}

export function formatDurationMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0m';
  const totalSeconds = Math.round(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const totalMinutes = Math.round(totalSeconds / 60);
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const hours = totalMinutes / 60;
  if (Number.isInteger(hours) && hours < 24) return `${hours}h`;
  if (hours >= 24 && totalMinutes % 1440 === 0) return `${totalMinutes / 1440}d`;
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  return m === 0 ? `${h}h` : `${h}h ${m}m`;
}

export function formatClockTime(iso: string): string | null {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return null;
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

export function formatTimestamp(iso?: string): string {
  if (!iso) return '—';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  const d = new Date(ts);
  const day = String(d.getDate()).padStart(2, '0');
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${day}/${month} ${hh}:${mm}`;
}

export function formatRelativeTimeFromNow(iso: string, now = Date.now()): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '';
  const diffMs = ts - now;
  const absMin = Math.round(Math.abs(diffMs) / 60_000);
  if (absMin < 1) return diffMs >= 0 ? 'in <1m' : 'just now';
  if (absMin < 60) return diffMs >= 0 ? `in ${absMin}m` : `${absMin}m ago`;
  const absHr = Math.floor(absMin / 60);
  const remMin = absMin % 60;
  if (absHr < 24) {
    const label = remMin > 0 ? `${absHr}h ${remMin}m` : `${absHr}h`;
    return diffMs >= 0 ? `in ${label}` : `${label} ago`;
  }
  const absDays = Math.floor(absHr / 24);
  return diffMs >= 0 ? `in ${absDays}d` : `${absDays}d ago`;
}

export function formatTriggerSummary(trigger: ScheduleTrigger): string {
  switch (trigger.kind) {
    case 'at':
      return `Once · ${formatTimestamp(trigger.runAt)}`;
    case 'interval':
      return `Every ${formatDurationMs(trigger.everyMs)}`;
    case 'cron':
      return trigger.timezone
        ? `Cron ${trigger.expression} (${trigger.timezone})`
        : `Cron ${trigger.expression}`;
    case 'quota_ready': {
      const minPct = trigger.minFiveHourPct ?? 20;
      return `Quota ${trigger.bucket} >= ${minPct}%`;
    }
    case 'quota_paced': {
      // Orch schedules carry no buckets.
      if (trigger.buckets.length === 0) return 'Quota paced';
      const enabledCount = trigger.buckets.filter((b) => b.enabled !== false).length;
      const count = enabledCount > 0 ? enabledCount : trigger.buckets.length;
      return `Quota paced (${count} bucket${count === 1 ? '' : 's'})`;
    }
  }
}

export function formatScheduleSubtitle(
  job: ScheduleJob,
  now = Date.now(),
  { issueWorker = true }: { issueWorker?: boolean } = {},
): string {
  if (job.status === 'running') {
    return 'Running now';
  }
  if (job.trigger.kind === 'quota_paced') {
    if (job.status === 'paused') {
      return `Paused \u00b7 ${formatTriggerSummary(job.trigger)}`;
    }
    const parts: string[] = [];
    const qs = job.quotaStatus;
    const reason = qs?.reason ?? qs?.decision?.reason;
    const nextIso = job.nextRunAt ?? qs?.decision?.nextWakeupAt ?? qs?.nextCheckAt;
    if (reason) {
      parts.push(/^waiting\b/i.test(reason) ? reason : `Waiting: ${reason}`);
    } else if (job.trigger.buckets.length === 0) {
      parts.push('Quota paced');
    } else {
      const enabledCount = job.trigger.buckets.filter((b) => b.enabled !== false).length;
      const count = enabledCount > 0 ? enabledCount : job.trigger.buckets.length;
      parts.push(`Paced (${count} bucket${count === 1 ? '' : 's'})`);
    }
    if (nextIso) {
      const clock = formatClockTime(nextIso);
      if (clock) parts.push(`next ~${clock}`);
    }
    if (issueWorker && isIssueWorkerActionEnabled(job.action)) {
      parts.push('Issue worker');
    }
    return parts.join(' \u00b7 ');
  }
  if (job.trigger.kind === 'quota_ready') {
    const parts: string[] = [job.trigger.bucket];
    const qs = job.quotaStatus;
    if (qs?.resetsAt) {
      const clock = formatClockTime(qs.resetsAt);
      parts.push(clock ? `resets ~${clock}` : `resets ${qs.resetsAt}`);
    } else if (typeof qs?.remainingFiveHourPct === 'number') {
      parts.push(`${Math.round(qs.remainingFiveHourPct)}% 5h left`);
    } else if (qs?.note) {
      parts.push(qs.note);
    } else {
      const minPct = job.trigger.minFiveHourPct ?? 20;
      parts.push(`waits for >=${minPct}%`);
    }
    return parts.join(' \u00b7 ');
  }
  if (job.nextRunAt && (job.status === 'scheduled' || job.status === 'paused')) {
    const rel = formatRelativeTimeFromNow(job.nextRunAt, now);
    const clock = formatClockTime(job.nextRunAt);
    return clock ? `${rel} (${clock})` : rel;
  }
  if (job.status === 'paused') return `Paused \u00b7 ${formatTriggerSummary(job.trigger)}`;
  if (job.lastRunAt) return `${scheduleStatusLabel(job.status)} \u00b7 ${formatRelativeTimeFromNow(job.lastRunAt, now)}`;
  return formatTriggerSummary(job.trigger);
}

/** Trigger line of a list card: what fires the job, and when next if known. */
export function formatCardTrigger(job: ScheduleJob, now = Date.now()): string {
  // The card shows "Issue worker" as a badge of its own.
  const subtitle = formatScheduleSubtitle(job, now, { issueWorker: false });
  // Quota subtitles already describe the trigger.
  if (job.trigger.kind === 'quota_ready' || job.trigger.kind === 'quota_paced') return subtitle;
  const summary = formatTriggerSummary(job.trigger);
  return subtitle.includes(summary) ? subtitle : `${summary} \u00b7 ${subtitle}`;
}

export function folderBasename(cwd: string): string {
  const parts = cwd.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? cwd;
}

export function formatActionSummary(action: ScheduleAction): string {
  switch (action.kind) {
    case 'new_session': {
      const folder = folderBasename(action.cwd);
      const label = agentMeta(action.agent).label;
      return `New ${label} in ${folder}`;
    }
    case 'follow_up':
      return `Follow-up · ${action.sessionId.slice(0, 12)}`;
    case 'shell':
      return `Shell · ${action.command.trim().slice(0, 48)}`;
    case 'orch':
      return `Orch · ${folderBasename(action.cwd)} (max ${action.maxIssues ?? 1})`;
  }
}

export function formatDateTimeLocalInput(iso: string): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return '';
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function parseDateTimeLocalToIso(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const ts = Date.parse(trimmed);
  if (Number.isNaN(ts)) return null;
  return new Date(ts).toISOString();
}

export function addMinutesLocalInput(minutes: number, now = new Date()): string {
  const target = new Date(now.getTime() + minutes * 60_000);
  return formatDateTimeLocalInput(target.toISOString());
}

export function tomorrowAtLocalInput(hour: number, minute: number, now = new Date()): string {
  const target = new Date(now);
  target.setDate(target.getDate() + 1);
  target.setHours(hour, minute, 0, 0);
  return formatDateTimeLocalInput(target.toISOString());
}

export const INTERVAL_PRESETS: ReadonlyArray<{ label: string; minutes: number }> = [
  { label: '15m', minutes: 15 },
  { label: '1h', minutes: 60 },
  { label: '6h', minutes: 360 },
  { label: '24h', minutes: 1440 },
];

export const CRON_PRESETS: ReadonlyArray<{ label: string; expression: string }> = [
  { label: 'Daily 08:30', expression: '30 8 * * *' },
  { label: 'Weekdays 09:00', expression: '0 9 * * 1-5' },
  { label: 'Hourly', expression: '0 * * * *' },
];

export const QUOTA_BUCKET_OPTIONS: ReadonlyArray<{ value: QuotaBucketId; label: string }> =
  KNOWN_QUOTA_BUCKETS.map((bucket) => ({
    value: bucket,
    label:
      bucket === 'agy:gemini'
        ? 'Antigravity · Gemini (agy:gemini)'
        : bucket === 'agy:claude'
          ? 'Antigravity · Claude (agy:claude)'
          : 'Claude Code (claude)',
  }));

export function quotaBucketForAgent(agent: AgentType, model?: string): QuotaBucketId {
  if (agent === 'claude') return 'claude';
  if (agent === 'agy') {
    return model && /claude/i.test(model) ? 'agy:claude' : 'agy:gemini';
  }
  return 'agy:gemini';
}

export interface DepletedQuotaInfo {
  bucket: QuotaBucketId;
  label: string;
  resetsAt?: string;
}

export interface QuickScheduleTriggerOptions {
  quotaReset?: boolean;
  bucket?: QuotaBucketId;
  minFiveHourPct?: number;
  now?: number;
}

export function buildQuickScheduleTrigger(opts: QuickScheduleTriggerOptions): ScheduleTrigger {
  if (opts.quotaReset) {
    return {
      kind: 'quota_ready',
      bucket: opts.bucket ?? 'agy:gemini',
      minFiveHourPct: opts.minFiveHourPct ?? 20,
      requireWeeklyAvailable: true,
      waitForReset: true,
    };
  }
  const base = opts.now ?? Date.now();
  return { kind: 'at', runAt: new Date(base + 30 * 60_000).toISOString() };
}

export function getDepletedQuota(
  agent: AgentType,
  quota: AgentQuota | QuotaResponse | null | undefined,
  model?: string,
): DepletedQuotaInfo | null {
  if (!quota) return null;
  if (agent !== 'agy' && agent !== 'claude') return null;

  const agentQuota: AgentQuota | null =
    'agy' in quota || 'claude' in quota
      ? (quota as QuotaResponse)[agent] ?? null
      : (quota as AgentQuota);
  if (!agentQuota) return null;

  const useSecondary = agent === 'agy' && Boolean(model && /claude/i.test(model));
  const target = useSecondary && agentQuota.secondary ? agentQuota.secondary : agentQuota;
  const depleted = target.fiveHourRemaining === 0 || target.weeklyRemaining === 0;
  if (!depleted) return null;

  const bucket = quotaBucketForAgent(agent, model);
  return {
    bucket,
    label: 'Run when quota resets',
    resetsAt:
      target.fiveHourRemaining === 0 ? target.fiveHourResets : target.weeklyResets,
  };
}

export type OrchTone = 'green' | 'amber' | 'neutral' | 'red';

const ORCH_OUTCOMES: Record<OrchRunOutcome, { label: string; tone: OrchTone }> = {
  merged: { label: 'Merged', tone: 'green' },
  auto_merge: { label: 'Auto-merge', tone: 'green' },
  needs_human: { label: 'Needs human', tone: 'amber' },
  parked: { label: 'Parked', tone: 'amber' },
  ci_timeout: { label: 'CI timeout', tone: 'amber' },
  no_ready_issues: { label: 'No ready issues', tone: 'neutral' },
  deferred_locked: { label: 'Deferred (locked)', tone: 'neutral' },
  mixed: { label: 'Mixed', tone: 'neutral' },
  error: { label: 'Error', tone: 'red' },
  review_error: { label: 'Review error', tone: 'red' },
};

/** Label and tone of an orch outcome; values from a newer daemon render as neutral. */
export function orchOutcomeInfo(outcome: string): { label: string; tone: OrchTone } {
  if (Object.prototype.hasOwnProperty.call(ORCH_OUTCOMES, outcome)) {
    return ORCH_OUTCOMES[outcome as OrchRunOutcome];
  }
  const text = outcome.replace(/[_-]+/g, ' ').trim();
  return { label: text ? text[0].toUpperCase() + text.slice(1) : 'Unknown', tone: 'neutral' };
}

/** Colour of the small status dot in front of an orch outcome; the text stays neutral. */
export function orchToneDotClass(tone: OrchTone): string {
  switch (tone) {
    case 'green':
      return 'before:bg-success';
    case 'amber':
      return 'before:bg-warning';
    case 'red':
      return 'before:bg-danger';
    case 'neutral':
      return 'before:bg-(--text-color-muted)';
  }
}

export function isHttpUrl(url: string | undefined): url is string {
  if (!url) return false;
  try {
    const { protocol } = new URL(url);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

const clockTime = (d: Date) =>
  `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;

/** "29/12 18:07 → 18:30"; the end repeats the date only when it falls on another day. */
export function formatRunRange(start: string, end?: string): string {
  const from = formatTimestamp(start);
  if (!end) return from;
  const to = new Date(end);
  if (Number.isNaN(to.getTime())) return from;
  const sameDay = new Date(start).toDateString() === to.toDateString();
  return `${from} → ${sameDay ? clockTime(to) : formatTimestamp(end)}`;
}

/** "next check in 55m (16:33)". */
export function formatNextCheck(iso: string, now = Date.now()): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return `next check ${iso}`;
  const near = Math.abs(at.getTime() - now) < 86_400_000;
  return `next check ${formatRelativeTimeFromNow(iso, now)} (${near ? clockTime(at) : formatTimestamp(iso)})`;
}

/** Splits "No eligible open issues (checked 6, skipped 6)" into a title and a detail. */
export function splitDecisionReason(reason: string): { title: string; detail?: string } {
  const match = /^(.*\S)\s*\(([^()]+)\)$/.exec(reason.trim());
  if (!match) return { title: reason };
  return { title: match[1], detail: match[2][0].toUpperCase() + match[2].slice(1) };
}

/** The daemon's compact decision summary, e.g. "claude (#4, 5h 62%, wk 91%, cap 45m)". */
const DAEMON_SUMMARY = /^(manual: )?[a-z]+(:[a-z]+)?( \([^()]*\))?$/;

/**
 * Agent, quotas and cap of a run as one line, each shown once. `summary` is returned only when
 * the daemon's decision summary says something the line does not.
 */
export function describeRunUsage(
  run: ScheduleRun,
  fallbackAgent?: string,
): { usage: string; summary?: string } {
  const bucket = run.selectedBucket ?? run.decision?.selectedBucket;
  const candidate = run.decision?.candidates.find((c) => c.bucket === bucket);
  const text = run.decisionSummary?.trim();
  const fiveHour = candidate?.fiveHourRemaining ?? text?.match(/\b5h (\d+)%/)?.[1];
  const weekly = candidate?.weeklyRemaining ?? text?.match(/\bwk (\d+)%/)?.[1];
  const cap = run.computedMaxDurationMs;
  const usage = [
    bucket ?? fallbackAgent,
    fiveHour !== undefined ? `5h ${Math.round(Number(fiveHour))}%` : undefined,
    weekly !== undefined ? `week ${Math.round(Number(weekly))}%` : undefined,
    typeof cap === 'number' ? `cap ${formatDurationMinutes(cap)}` : undefined,
    run.decision?.activeWindowName,
  ]
    .filter(Boolean)
    .join(' · ');
  return { usage, summary: text && !DAEMON_SUMMARY.test(text) ? text : undefined };
}
