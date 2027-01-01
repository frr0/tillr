import type {
  AgentType,
  ClaudePermissionMode,
  EffortLevel,
  NativeBillingMode,
  QuotaBucketId,
  QuotaPacedTimeWindow,
  ScheduleAction,
  ScheduleIssueWorkerConfig,
  ScheduleJob,
  ScheduleMissedPolicy,
  ScheduleTrigger,
} from '@tillr/shared';
import {
  addMinutesLocalInput,
  defaultBrowserTimezone,
  formatDateTimeLocalInput,
} from '../../schedules/scheduleFormat';

export interface ScheduleFormInitial {
  name?: string;
  trigger?: Partial<ScheduleTrigger> & { kind: ScheduleTrigger['kind'] };
  action?: Partial<ScheduleAction> & { kind: ScheduleAction['kind'] };
  missedPolicy?: ScheduleMissedPolicy;
}

export interface HiddenActionFields {
  safeMode?: boolean;
  browserTools?: boolean;
  disableSkills?: boolean;
  billingMode?: NativeBillingMode;
}

export interface PacedBucketDraft {
  bucket: QuotaBucketId;
  enabled: boolean;
  priority: string;
  model: string;
  effort: EffortLevel | '';
  maxConcurrent?: number;
}

export interface PacedWindowDraft {
  id: string;
  name: string;
  startTime: string;
  endTime: string;
  minFiveHourPct: string;
  allowRun: boolean;
  allowExpiringSurplus: boolean;
  days?: number[];
  minWeeklyPct?: number;
  expiringThresholdMs?: number;
  maxDurationMs?: number;
}

export interface TriggerSnapshot {
  triggerTab: TriggerTab;
  bucket: QuotaBucketId;
  minFiveHourPct: string;
  requireWeeklyAvailable: boolean | undefined;
  waitForReset: boolean | undefined;
  runAtLocal: string;
  recurringMode: RecurringMode;
  intervalMinutes: string;
  cronExpression: string;
  cronTimezone: string;
  pacedBuckets: PacedBucketDraft[];
  pacedTimezone: string;
  pacedWindows: PacedWindowDraft[];
  pacedMinDurationMin: string;
  pacedMaxDurationMin: string;
  pacedGracePeriodMin: string;
  pacedMaxConcurrent: string;
}

export interface ActionSnapshot {
  actionTab: ActionTab;
  agent: AgentType;
  cwd: string;
  model: string;
  effort: EffortLevel | '';
  permissionMode: ClaudePermissionMode;
  worktree: boolean | undefined;
  requireApprovalForExternalGithub: boolean;
  prompt: string;
  followUpSessionId: string;
  shellCommand: string;
  shellTimeoutSec: string;
  maxIssues: number;
  hiddenFields: HiddenActionFields;
  issueWorkerEnabled: boolean;
  iwRepo: string;
  iwOrder: 'oldest' | 'newest';
  iwSkipWithOpenPr: boolean;
  iwIncludeLabels: string;
  iwExcludeLabels: string;
  iwExcludeKeywords: string;
  iwExcludeNumbers: string;
  iwIssues: boolean;
  iwPrDependabot: boolean;
  iwPrOwn: boolean;
  iwPrOthers: boolean;
  iwPrAutoMerge: boolean;
  /** The worker as saved or prefilled: keys the form does not edit are sent back from here. */
  iwSaved?: ScheduleIssueWorkerConfig;
}

export type TriggerTab = 'quota_ready' | 'at' | 'recurring' | 'quota_paced';
export type RecurringMode = 'interval' | 'cron';
export type ActionTab = 'new_session' | 'follow_up' | 'shell' | 'orch';
/** The kind of work as the form presents it; `issues` is a quota paced session with the worker on. */
export type WorkChoice = 'issues' | 'prompt' | 'follow_up' | 'shell' | 'orch';

export const MIN_ORCH_ISSUES = 1;
export const MAX_ORCH_ISSUES = 20;

export const PACED_BUCKET_ORDER: readonly QuotaBucketId[] = ['claude', 'agy:gemini', 'agy:claude'];
export const PACED_EFFORT_OPTIONS: readonly EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max'];
export const TIME_HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
export const GH_REPO_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9_.-]+$/;

let nextWindowDraftId = 1;
export function createWindowDraftId(): string {
  return `win-${nextWindowDraftId++}`;
}

function defaultPacedBuckets(): PacedBucketDraft[] {
  return PACED_BUCKET_ORDER.map((bucket) => ({
    bucket,
    enabled: bucket === 'claude' || bucket === 'agy:gemini',
    priority: '1',
    model: '',
    effort: '',
  }));
}

export function windowsToDrafts(windows: readonly QuotaPacedTimeWindow[]): PacedWindowDraft[] {
  return windows.map((w) => ({
    id: createWindowDraftId(),
    name: w.name ?? '',
    startTime: w.startTime,
    endTime: w.endTime,
    minFiveHourPct: String(w.minFiveHourPct),
    allowRun: w.allowRun !== false,
    allowExpiringSurplus: w.allowExpiringSurplus !== false,
    ...(w.days !== undefined ? { days: w.days } : {}),
    ...(w.minWeeklyPct !== undefined ? { minWeeklyPct: w.minWeeklyPct } : {}),
    ...(w.expiringThresholdMs !== undefined ? { expiringThresholdMs: w.expiringThresholdMs } : {}),
    ...(w.maxDurationMs !== undefined ? { maxDurationMs: w.maxDurationMs } : {}),
  }));
}

function msToMinutesInput(ms: number): string {
  const mins = ms / 60_000;
  return Number.isInteger(mins) ? String(mins) : String(Number(mins.toFixed(2)));
}

function defaultRunAtLocal(): string {
  return addMinutesLocalInput(30);
}

function extractHiddenActionFields(action?: Partial<ScheduleAction> & { kind: ScheduleAction['kind'] }): HiddenActionFields {
  if (!action || action.kind !== 'new_session') return {};
  return {
    ...(action.safeMode !== undefined ? { safeMode: action.safeMode } : {}),
    ...(action.browserTools !== undefined ? { browserTools: action.browserTools } : {}),
    ...(action.disableSkills !== undefined ? { disableSkills: action.disableSkills } : {}),
    ...(action.billingMode !== undefined ? { billingMode: action.billingMode } : {}),
  };
}

// An absent flag and `false` mean the same to the daemon.
function hiddenFieldsEqual(a: HiddenActionFields, b: HiddenActionFields): boolean {
  return (
    Boolean(a.safeMode) === Boolean(b.safeMode) &&
    Boolean(a.browserTools) === Boolean(b.browserTools) &&
    Boolean(a.disableSkills) === Boolean(b.disableSkills) &&
    a.billingMode === b.billingMode
  );
}

function pacedBucketsEqual(a: PacedBucketDraft[], b: PacedBucketDraft[]): boolean {
  if (a.length !== b.length) return false;
  return a.every(
    (entry, i) =>
      entry.bucket === b[i].bucket &&
      entry.enabled === b[i].enabled &&
      entry.priority.trim() === b[i].priority.trim() &&
      entry.model.trim() === b[i].model.trim() &&
      entry.effort === b[i].effort &&
      entry.maxConcurrent === b[i].maxConcurrent,
  );
}

function pacedWindowsEqual(a: PacedWindowDraft[], b: PacedWindowDraft[]): boolean {
  if (a.length !== b.length) return false;
  return a.every(
    (w, i) =>
      w.name.trim() === b[i].name.trim() &&
      w.startTime.trim() === b[i].startTime.trim() &&
      w.endTime.trim() === b[i].endTime.trim() &&
      w.minFiveHourPct.trim() === b[i].minFiveHourPct.trim() &&
      w.allowRun === b[i].allowRun &&
      w.allowExpiringSurplus === b[i].allowExpiringSurplus &&
      JSON.stringify(w.days ?? null) === JSON.stringify(b[i].days ?? null) &&
      w.minWeeklyPct === b[i].minWeeklyPct &&
      w.expiringThresholdMs === b[i].expiringThresholdMs &&
      w.maxDurationMs === b[i].maxDurationMs,
  );
}

export function triggerSnapshotsEqual(a: TriggerSnapshot, b: TriggerSnapshot): boolean {
  return (
    a.triggerTab === b.triggerTab &&
    a.bucket === b.bucket &&
    a.minFiveHourPct.trim() === b.minFiveHourPct.trim() &&
    a.requireWeeklyAvailable === b.requireWeeklyAvailable &&
    a.waitForReset === b.waitForReset &&
    a.runAtLocal === b.runAtLocal &&
    a.recurringMode === b.recurringMode &&
    a.intervalMinutes.trim() === b.intervalMinutes.trim() &&
    a.cronExpression.trim() === b.cronExpression.trim() &&
    a.cronTimezone.trim() === b.cronTimezone.trim() &&
    pacedBucketsEqual(a.pacedBuckets, b.pacedBuckets) &&
    a.pacedTimezone.trim() === b.pacedTimezone.trim() &&
    pacedWindowsEqual(a.pacedWindows, b.pacedWindows) &&
    a.pacedMinDurationMin.trim() === b.pacedMinDurationMin.trim() &&
    a.pacedMaxDurationMin.trim() === b.pacedMaxDurationMin.trim() &&
    a.pacedGracePeriodMin.trim() === b.pacedGracePeriodMin.trim() &&
    a.pacedMaxConcurrent.trim() === b.pacedMaxConcurrent.trim()
  );
}

export function actionSnapshotsEqual(a: ActionSnapshot, b: ActionSnapshot): boolean {
  return (
    a.actionTab === b.actionTab &&
    a.agent === b.agent &&
    a.cwd.trim() === b.cwd.trim() &&
    a.model.trim() === b.model.trim() &&
    a.effort === b.effort &&
    a.permissionMode === b.permissionMode &&
    Boolean(a.worktree) === Boolean(b.worktree) &&
    a.requireApprovalForExternalGithub === b.requireApprovalForExternalGithub &&
    a.prompt.trim() === b.prompt.trim() &&
    a.followUpSessionId.trim() === b.followUpSessionId.trim() &&
    a.shellCommand.trim() === b.shellCommand.trim() &&
    a.shellTimeoutSec.trim() === b.shellTimeoutSec.trim() &&
    a.maxIssues === b.maxIssues &&
    hiddenFieldsEqual(a.hiddenFields, b.hiddenFields) &&
    a.issueWorkerEnabled === b.issueWorkerEnabled &&
    a.iwRepo.trim() === b.iwRepo.trim() &&
    a.iwOrder === b.iwOrder &&
    a.iwSkipWithOpenPr === b.iwSkipWithOpenPr &&
    a.iwIncludeLabels.trim() === b.iwIncludeLabels.trim() &&
    a.iwExcludeLabels.trim() === b.iwExcludeLabels.trim() &&
    a.iwExcludeKeywords.trim() === b.iwExcludeKeywords.trim() &&
    a.iwExcludeNumbers.trim() === b.iwExcludeNumbers.trim() &&
    a.iwIssues === b.iwIssues &&
    a.iwPrDependabot === b.iwPrDependabot &&
    a.iwPrOwn === b.iwPrOwn &&
    a.iwPrOthers === b.iwPrOthers &&
    a.iwPrAutoMerge === b.iwPrAutoMerge
  );
}

/** Field values for a new form, or the ones read from the edited job or the prefill. */
export function initialSnapshots(
  editingJob: ScheduleJob | null | undefined,
  initial: ScheduleFormInitial | null | undefined,
  fallbackCwd: string,
): { trigger: TriggerSnapshot; action: ActionSnapshot } {
  const sourceTrigger = editingJob?.trigger ?? initial?.trigger;
  const sourceAction = editingJob?.action ?? initial?.action;

  const nextRunAtDefault = defaultRunAtLocal();
  const triggerSnap: TriggerSnapshot = {
    triggerTab: 'quota_ready',
    bucket: 'agy:gemini',
    minFiveHourPct: '20',
    requireWeeklyAvailable: true,
    waitForReset: true,
    runAtLocal: nextRunAtDefault,
    recurringMode: 'interval',
    intervalMinutes: '60',
    cronExpression: '30 8 * * *',
    cronTimezone: '',
    pacedBuckets: defaultPacedBuckets(),
    pacedTimezone: defaultBrowserTimezone(),
    pacedWindows: [],
    pacedMinDurationMin: '10',
    pacedMaxDurationMin: '45',
    pacedGracePeriodMin: '3',
    pacedMaxConcurrent: '1',
  };

  if (!sourceTrigger || sourceTrigger.kind === 'quota_ready') {
    triggerSnap.triggerTab = 'quota_ready';
    if (sourceTrigger?.kind === 'quota_ready') {
      triggerSnap.bucket = sourceTrigger.bucket || 'agy:gemini';
      triggerSnap.minFiveHourPct =
        sourceTrigger.minFiveHourPct !== undefined
          ? String(sourceTrigger.minFiveHourPct)
          : editingJob
            ? ''
            : '20';
      triggerSnap.requireWeeklyAvailable = editingJob
        ? sourceTrigger.requireWeeklyAvailable
        : sourceTrigger.requireWeeklyAvailable ?? true;
      triggerSnap.waitForReset = editingJob
        ? sourceTrigger.waitForReset
        : sourceTrigger.waitForReset ?? true;
    }
  } else if (sourceTrigger.kind === 'at') {
    triggerSnap.triggerTab = 'at';
    triggerSnap.runAtLocal = sourceTrigger.runAt
      ? formatDateTimeLocalInput(sourceTrigger.runAt) || nextRunAtDefault
      : nextRunAtDefault;
  } else if (sourceTrigger.kind === 'interval') {
    triggerSnap.triggerTab = 'recurring';
    triggerSnap.recurringMode = 'interval';
    triggerSnap.intervalMinutes = sourceTrigger.everyMs
      ? String(Math.max(1, Math.round(sourceTrigger.everyMs / 60_000)))
      : '60';
  } else if (sourceTrigger.kind === 'cron') {
    triggerSnap.triggerTab = 'recurring';
    triggerSnap.recurringMode = 'cron';
    triggerSnap.cronExpression = sourceTrigger.expression ?? '30 8 * * *';
    triggerSnap.cronTimezone = sourceTrigger.timezone ?? '';
  } else if (sourceTrigger.kind === 'quota_paced') {
    triggerSnap.triggerTab = 'quota_paced';
    const configured = sourceTrigger.buckets ?? [];
    if (configured.length > 0) {
      const byBucket = new Map(configured.map((b) => [b.bucket, b]));
      const drafts: PacedBucketDraft[] = PACED_BUCKET_ORDER.map((bucket) => {
        const existing = byBucket.get(bucket);
        if (!existing) {
          return { bucket, enabled: false, priority: '1', model: '', effort: '' };
        }
        return {
          bucket,
          enabled: existing.enabled !== false,
          priority: existing.priority !== undefined ? String(existing.priority) : '1',
          model: existing.model ?? '',
          effort: (existing.effort as EffortLevel | undefined) ?? '',
          ...(existing.maxConcurrent !== undefined ? { maxConcurrent: existing.maxConcurrent } : {}),
        };
      });
      for (const extra of configured) {
        if (!PACED_BUCKET_ORDER.includes(extra.bucket)) {
          drafts.push({
            bucket: extra.bucket,
            enabled: extra.enabled !== false,
            priority: extra.priority !== undefined ? String(extra.priority) : '1',
            model: extra.model ?? '',
            effort: (extra.effort as EffortLevel | undefined) ?? '',
            ...(extra.maxConcurrent !== undefined ? { maxConcurrent: extra.maxConcurrent } : {}),
          });
        }
      }
      triggerSnap.pacedBuckets = drafts;
    }
    triggerSnap.pacedTimezone = sourceTrigger.timezone ?? (editingJob ? '' : defaultBrowserTimezone());
    triggerSnap.pacedWindows = sourceTrigger.windows ? windowsToDrafts(sourceTrigger.windows) : [];
    triggerSnap.pacedMinDurationMin =
      sourceTrigger.minDurationMs !== undefined
        ? msToMinutesInput(sourceTrigger.minDurationMs)
        : '10';
    triggerSnap.pacedMaxDurationMin =
      sourceTrigger.maxDurationMs !== undefined
        ? msToMinutesInput(sourceTrigger.maxDurationMs)
        : '45';
    triggerSnap.pacedGracePeriodMin =
      sourceTrigger.gracePeriodMs !== undefined
        ? msToMinutesInput(sourceTrigger.gracePeriodMs)
        : '3';
    triggerSnap.pacedMaxConcurrent =
      sourceTrigger.maxConcurrentGlobal !== undefined
        ? String(sourceTrigger.maxConcurrentGlobal)
        : '1';
  }

  const actionSnap: ActionSnapshot = {
    actionTab: 'new_session',
    agent: 'agy',
    cwd: fallbackCwd,
    model: '',
    effort: '',
    permissionMode: 'auto',
    worktree: triggerSnap.triggerTab === 'quota_paced' && !editingJob ? true : undefined,
    requireApprovalForExternalGithub:
      (sourceAction?.kind === 'new_session' || sourceAction?.kind === 'follow_up') &&
      sourceAction.requireApprovalForExternalGithub === true,
    prompt: '',
    followUpSessionId: '',
    shellCommand: '',
    shellTimeoutSec: '300',
    maxIssues: MIN_ORCH_ISSUES,
    hiddenFields: {},
    issueWorkerEnabled: false,
    iwRepo: '',
    iwOrder: 'oldest',
    iwSkipWithOpenPr: true,
    iwIncludeLabels: '',
    iwExcludeLabels: '',
    iwExcludeKeywords: '',
    iwExcludeNumbers: '',
    iwIssues: true,
    iwPrDependabot: false,
    iwPrOwn: false,
    iwPrOthers: false,
    iwPrAutoMerge: false,
  };

  if (!sourceAction || sourceAction.kind === 'new_session') {
    actionSnap.actionTab = 'new_session';
    if (sourceAction?.kind === 'new_session') {
      actionSnap.agent = sourceAction.agent || 'agy';
      actionSnap.cwd = sourceAction.cwd || fallbackCwd;
      actionSnap.model = sourceAction.model ?? '';
      actionSnap.effort = sourceAction.effort ?? '';
      actionSnap.permissionMode = sourceAction.permissionMode ?? 'auto';
      actionSnap.worktree = sourceAction.worktree;
      actionSnap.prompt = sourceAction.prompt ?? '';
      actionSnap.hiddenFields = extractHiddenActionFields(sourceAction);
      const iw = sourceAction.issueWorker;
      if (iw) {
        actionSnap.issueWorkerEnabled = iw.enabled !== false;
        actionSnap.iwRepo = iw.repo ?? '';
        actionSnap.iwOrder = iw.order ?? 'oldest';
        actionSnap.iwSkipWithOpenPr = iw.skipWithOpenPr !== false;
        actionSnap.iwIncludeLabels = (iw.includeLabels ?? []).join(', ');
        actionSnap.iwExcludeLabels = (iw.excludeLabels ?? []).join(', ');
        actionSnap.iwExcludeKeywords = (iw.excludeKeywords ?? []).join(', ');
        actionSnap.iwExcludeNumbers = (iw.excludeNumbers ?? []).join(', ');
        actionSnap.iwIssues = iw.issues !== false;
        actionSnap.iwPrDependabot = iw.pullRequests?.dependabot === true;
        actionSnap.iwPrOwn = iw.pullRequests?.own === true;
        actionSnap.iwPrOthers = iw.pullRequests?.others === true;
        actionSnap.iwPrAutoMerge = iw.pullRequests?.autoMerge === true;
        actionSnap.iwSaved = iw;
      }
    }
  } else if (sourceAction.kind === 'orch') {
    actionSnap.actionTab = 'orch';
    actionSnap.cwd = sourceAction.cwd || fallbackCwd;
    actionSnap.maxIssues = sourceAction.maxIssues ?? MIN_ORCH_ISSUES;
  } else if (sourceAction.kind === 'follow_up' && triggerSnap.triggerTab !== 'quota_paced') {
    actionSnap.actionTab = 'follow_up';
    actionSnap.followUpSessionId = sourceAction.sessionId ?? '';
    actionSnap.prompt = sourceAction.prompt ?? '';
  } else if (sourceAction.kind === 'shell' && triggerSnap.triggerTab !== 'quota_paced') {
    actionSnap.actionTab = 'shell';
    actionSnap.cwd = sourceAction.cwd ?? fallbackCwd;
    actionSnap.shellCommand = sourceAction.command ?? '';
    actionSnap.shellTimeoutSec = sourceAction.timeoutMs
      ? String(Math.max(1, Math.round(sourceAction.timeoutMs / 1000)))
      : '300';
  }

  return { trigger: triggerSnap, action: actionSnap };
}
