import { useEffect, useRef, useState } from 'react';
import type {
  AgentType,
  ClaudePermissionMode,
  CreateScheduleRequest,
  EffortLevel,
  ModelsResponse,
  NativeBillingMode,
  ProjectInfo,
  QuotaBucketId,
  QuotaPacedBucketConfig,
  QuotaPacedTimeWindow,
  ScheduleAction,
  ScheduleIssueWorkerConfig,
  ScheduleJob,
  ScheduleMissedPolicy,
  ScheduleTrigger,
  UpdateScheduleRequest,
} from '@tillr/shared';
import { DEFAULT_MODEL_TITLE, defaultModelDescription, visibleModels } from '@tillr/shared';
import { AlertTriangle, CalendarClock, Folder, Play, Plus, Terminal, X, Zap } from 'lucide-react';
import { AGENT_ORDER, agentMeta } from '../agents';
import { effortsFor } from '../effort';
import { BottomSheet } from './BottomSheet';
import { ToggleSwitch } from './ToggleSwitch';
import {
  addMinutesLocalInput,
  agentForQuotaBucket,
  CRON_PRESETS,
  DAY_NIGHT_WINDOWS,
  defaultBrowserTimezone,
  formatDateTimeLocalInput,
  INTERVAL_PRESETS,
  parseCommaList,
  parseDateTimeLocalToIso,
  parseIssueNumberList,
  QUOTA_BUCKET_OPTIONS,
  tomorrowAtLocalInput,
} from '../schedules/scheduleFormat';

export interface ScheduleFormInitial {
  name?: string;
  trigger?: Partial<ScheduleTrigger> & { kind: ScheduleTrigger['kind'] };
  action?: Partial<ScheduleAction> & { kind: ScheduleAction['kind'] };
  missedPolicy?: ScheduleMissedPolicy;
}

export interface ScheduleFormSheetProps {
  open: boolean;
  onClose: () => void;
  editingJob?: ScheduleJob | null;
  initial?: ScheduleFormInitial | null;
  projects: ProjectInfo[];
  generalDir?: string;
  activeSessionId?: string | null;
  activeSessionTitle?: string;
  onListModels?: (agent: AgentType) => Promise<ModelsResponse>;
  onCreate: (req: CreateScheduleRequest) => Promise<ScheduleJob>;
  onUpdate: (id: string, req: UpdateScheduleRequest) => Promise<ScheduleJob>;
  onSaved?: (job: ScheduleJob) => void;
}

interface HiddenActionFields {
  safeMode?: boolean;
  browserTools?: boolean;
  disableSkills?: boolean;
  billingMode?: NativeBillingMode;
}

interface HiddenIssueWorkerFields {
  assignee?: string;
  milestone?: string;
  promptTemplate?: string;
  noIssueRetryMs?: number;
}

interface PacedBucketDraft {
  bucket: QuotaBucketId;
  enabled: boolean;
  priority: string;
  model: string;
  effort: EffortLevel | '';
  maxConcurrent?: number;
}

interface PacedWindowDraft {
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

interface TriggerSnapshot {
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

interface ActionSnapshot {
  actionTab: ActionTab;
  agent: AgentType;
  cwd: string;
  model: string;
  effort: EffortLevel | '';
  permissionMode: ClaudePermissionMode;
  worktree: boolean | undefined;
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
  iwHiddenFields: HiddenIssueWorkerFields;
}

type TriggerTab = 'quota_ready' | 'at' | 'recurring' | 'quota_paced';
type RecurringMode = 'interval' | 'cron';
type ActionTab = 'new_session' | 'follow_up' | 'shell' | 'orch';

const MIN_ORCH_ISSUES = 1;
const MAX_ORCH_ISSUES = 20;

const PACED_BUCKET_ORDER: readonly QuotaBucketId[] = ['claude', 'agy:gemini', 'agy:claude'];
const PACED_EFFORT_OPTIONS: readonly EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max'];
const TIME_HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const GH_REPO_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9_.-]+$/;

let nextWindowDraftId = 1;
function createWindowDraftId(): string {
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

function windowsToDrafts(windows: readonly QuotaPacedTimeWindow[]): PacedWindowDraft[] {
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

const INPUT_CLASS =
  'w-full min-h-11 rounded-xl bg-[#0a0a0b] border border-white/[0.1] px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-white/[0.25] transition-colors';
const LABEL_CLASS = 'block text-xs font-medium text-zinc-300';
const CHIP_BASE =
  'min-h-10 inline-flex items-center justify-center rounded-full px-3 text-xs font-medium border transition-colors';

function chipClass(active: boolean): string {
  return active
    ? `${CHIP_BASE} bg-accent/20 text-accent-soft border-accent/40`
    : `${CHIP_BASE} bg-[#0a0a0b] text-zinc-300 border-white/[0.08] hover:bg-white/[0.05]`;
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

function hiddenFieldsEqual(a: HiddenActionFields, b: HiddenActionFields): boolean {
  return (
    a.safeMode === b.safeMode &&
    a.browserTools === b.browserTools &&
    a.disableSkills === b.disableSkills &&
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

function triggerSnapshotsEqual(a: TriggerSnapshot, b: TriggerSnapshot): boolean {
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

function actionSnapshotsEqual(a: ActionSnapshot, b: ActionSnapshot): boolean {
  return (
    a.actionTab === b.actionTab &&
    a.agent === b.agent &&
    a.cwd.trim() === b.cwd.trim() &&
    a.model.trim() === b.model.trim() &&
    a.effort === b.effort &&
    a.permissionMode === b.permissionMode &&
    a.worktree === b.worktree &&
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
    a.iwHiddenFields.assignee === b.iwHiddenFields.assignee &&
    a.iwHiddenFields.milestone === b.iwHiddenFields.milestone &&
    a.iwHiddenFields.promptTemplate === b.iwHiddenFields.promptTemplate &&
    a.iwHiddenFields.noIssueRetryMs === b.iwHiddenFields.noIssueRetryMs
  );
}

export function ScheduleFormSheet({
  open,
  onClose,
  editingJob,
  initial,
  projects,
  generalDir,
  activeSessionId,
  activeSessionTitle,
  onListModels,
  onCreate,
  onUpdate,
  onSaved,
}: ScheduleFormSheetProps) {
  const defaultCwd = generalDir ?? projects[0]?.path ?? '';
  const defaultCwdRef = useRef(defaultCwd);
  defaultCwdRef.current = defaultCwd;

  const initialTriggerRef = useRef<TriggerSnapshot | null>(null);
  const initialActionRef = useRef<ActionSnapshot | null>(null);

  const [name, setName] = useState('');
  const [triggerTab, setTriggerTab] = useState<TriggerTab>('quota_ready');
  const [bucket, setBucket] = useState<QuotaBucketId>('agy:gemini');
  const [minFiveHourPct, setMinFiveHourPct] = useState('20');
  const [requireWeeklyAvailable, setRequireWeeklyAvailable] = useState<boolean | undefined>(true);
  const [waitForReset, setWaitForReset] = useState<boolean | undefined>(true);
  const [runAtLocal, setRunAtLocal] = useState(defaultRunAtLocal);
  const [recurringMode, setRecurringMode] = useState<RecurringMode>('interval');
  const [intervalMinutes, setIntervalMinutes] = useState('60');
  const [cronExpression, setCronExpression] = useState('30 8 * * *');
  const [cronTimezone, setCronTimezone] = useState('');
  const [pacedBuckets, setPacedBuckets] = useState<PacedBucketDraft[]>(defaultPacedBuckets);
  const [pacedTimezone, setPacedTimezone] = useState<string>(() => defaultBrowserTimezone());
  const [pacedWindows, setPacedWindows] = useState<PacedWindowDraft[]>([]);
  const [pacedMinDurationMin, setPacedMinDurationMin] = useState('10');
  const [pacedMaxDurationMin, setPacedMaxDurationMin] = useState('45');
  const [pacedGracePeriodMin, setPacedGracePeriodMin] = useState('3');
  const [pacedMaxConcurrent, setPacedMaxConcurrent] = useState('1');

  const [actionTab, setActionTab] = useState<ActionTab>('new_session');
  const [agent, setAgent] = useState<AgentType>('agy');
  const [cwd, setCwd] = useState(defaultCwd);
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState<EffortLevel | ''>('');
  const [permissionMode, setPermissionMode] = useState<ClaudePermissionMode>('auto');
  const [worktree, setWorktree] = useState<boolean | undefined>(undefined);
  const [hiddenActionFields, setHiddenActionFields] = useState<HiddenActionFields>({});
  const [issueWorkerEnabled, setIssueWorkerEnabled] = useState(false);
  const [iwRepo, setIwRepo] = useState('');
  const [iwOrder, setIwOrder] = useState<'oldest' | 'newest'>('oldest');
  const [iwSkipWithOpenPr, setIwSkipWithOpenPr] = useState(true);
  const [iwIncludeLabels, setIwIncludeLabels] = useState('');
  const [iwExcludeLabels, setIwExcludeLabels] = useState('');
  const [iwExcludeKeywords, setIwExcludeKeywords] = useState('');
  const [iwExcludeNumbers, setIwExcludeNumbers] = useState('');
  const [iwHiddenFields, setIwHiddenFields] = useState<HiddenIssueWorkerFields>({});
  const [prompt, setPrompt] = useState('');
  const [followUpSessionId, setFollowUpSessionId] = useState('');
  const [shellCommand, setShellCommand] = useState('');
  const [shellTimeoutSec, setShellTimeoutSec] = useState('300');
  const [maxIssues, setMaxIssues] = useState(MIN_ORCH_ISSUES);

  const [missedPolicy, setMissedPolicy] = useState<ScheduleMissedPolicy>('skip');
  const [modelsByAgent, setModelsByAgent] = useState<Record<string, ModelsResponse>>({});
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const errorRef = useRef<HTMLDivElement>(null);

  // The submit button sits in the footer: bring a new error into view.
  useEffect(() => {
    if (error) errorRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [error]);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setSubmitting(false);

    const fallbackCwd = defaultCwdRef.current;
    const sourceTrigger = editingJob?.trigger ?? initial?.trigger;
    const sourceAction = editingJob?.action ?? initial?.action;
    const sourceName = editingJob?.name ?? initial?.name ?? '';
    const sourceMissed = editingJob?.missedPolicy ?? initial?.missedPolicy ?? 'skip';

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
      iwHiddenFields: {},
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
          actionSnap.iwHiddenFields = {
            ...(iw.assignee !== undefined ? { assignee: iw.assignee } : {}),
            ...(iw.milestone !== undefined ? { milestone: iw.milestone } : {}),
            ...(iw.promptTemplate !== undefined ? { promptTemplate: iw.promptTemplate } : {}),
            ...(iw.noIssueRetryMs !== undefined ? { noIssueRetryMs: iw.noIssueRetryMs } : {}),
          };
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

    initialTriggerRef.current = editingJob ? triggerSnap : null;
    initialActionRef.current = editingJob ? actionSnap : null;

    setName(sourceName);
    setMissedPolicy(sourceMissed);
    setTriggerTab(triggerSnap.triggerTab);
    setBucket(triggerSnap.bucket);
    setMinFiveHourPct(triggerSnap.minFiveHourPct);
    setRequireWeeklyAvailable(triggerSnap.requireWeeklyAvailable);
    setWaitForReset(triggerSnap.waitForReset);
    setRunAtLocal(triggerSnap.runAtLocal);
    setRecurringMode(triggerSnap.recurringMode);
    setIntervalMinutes(triggerSnap.intervalMinutes);
    setCronExpression(triggerSnap.cronExpression);
    setCronTimezone(triggerSnap.cronTimezone);
    setPacedBuckets(triggerSnap.pacedBuckets);
    setPacedTimezone(triggerSnap.pacedTimezone);
    setPacedWindows(triggerSnap.pacedWindows);
    setPacedMinDurationMin(triggerSnap.pacedMinDurationMin);
    setPacedMaxDurationMin(triggerSnap.pacedMaxDurationMin);
    setPacedGracePeriodMin(triggerSnap.pacedGracePeriodMin);
    setPacedMaxConcurrent(triggerSnap.pacedMaxConcurrent);

    setActionTab(actionSnap.actionTab);
    setAgent(actionSnap.agent);
    setCwd(actionSnap.cwd);
    setModel(actionSnap.model);
    setEffort(actionSnap.effort);
    setPermissionMode(actionSnap.permissionMode);
    setWorktree(actionSnap.worktree);
    setHiddenActionFields(actionSnap.hiddenFields);
    setIssueWorkerEnabled(actionSnap.issueWorkerEnabled);
    setIwRepo(actionSnap.iwRepo);
    setIwOrder(actionSnap.iwOrder);
    setIwSkipWithOpenPr(actionSnap.iwSkipWithOpenPr);
    setIwIncludeLabels(actionSnap.iwIncludeLabels);
    setIwExcludeLabels(actionSnap.iwExcludeLabels);
    setIwExcludeKeywords(actionSnap.iwExcludeKeywords);
    setIwExcludeNumbers(actionSnap.iwExcludeNumbers);
    setIwHiddenFields(actionSnap.iwHiddenFields);
    setPrompt(actionSnap.prompt);
    setFollowUpSessionId(actionSnap.followUpSessionId);
    setShellCommand(actionSnap.shellCommand);
    setShellTimeoutSec(actionSnap.shellTimeoutSec);
    setMaxIssues(actionSnap.maxIssues);
  }, [open, editingJob, initial]);

  useEffect(() => {
    if (!open || !onListModels) return;
    const targets: AgentType[] =
      actionTab === 'orch'
        ? []
        : triggerTab === 'quota_paced'
        ? ['claude', 'agy']
        : actionTab === 'new_session'
          ? [agent]
          : [];
    const pending = targets.filter((a) => !modelsByAgent[a]);
    if (pending.length === 0) return;
    let cancelled = false;
    for (const targetAgent of pending) {
      onListModels(targetAgent)
        .then((res) => {
          if (!cancelled) setModelsByAgent((prev) => ({ ...prev, [targetAgent]: res }));
        })
        .catch(() => {
          // Model suggestions are optional; user can still type a custom model.
        });
    }
    return () => {
      cancelled = true;
    };
  }, [open, triggerTab, actionTab, agent, onListModels, modelsByAgent]);

  const modelOptions = visibleModels(modelsByAgent[agent], model);
  const availableEfforts =
    agent === 'opencode' || agent === 'copilot' || agent === 'native'
      ? []
      : effortsFor(modelOptions, model || undefined);

  const isQuotaPaced = triggerTab === 'quota_paced';
  const isOrch = actionTab === 'orch';
  const showPermissionWarning = permissionMode === 'auto';

  const handleSelectTriggerTab = (tab: TriggerTab) => {
    setTriggerTab(tab);
    if (tab === 'quota_paced') {
      setActionTab((prev) => (prev === 'orch' ? prev : 'new_session'));
      if (!editingJob) {
        setWorktree((prev) => (prev === undefined ? true : prev));
      }
    }
  };

  const updatePacedBucket = (bucketId: QuotaBucketId, patch: Partial<PacedBucketDraft>) => {
    setPacedBuckets((prev) =>
      prev.map((entry) => (entry.bucket === bucketId ? { ...entry, ...patch } : entry)),
    );
  };

  const updatePacedWindow = (windowId: string, patch: Partial<PacedWindowDraft>) => {
    setPacedWindows((prev) =>
      prev.map((w) => (w.id === windowId ? { ...w, ...patch } : w)),
    );
  };

  const removePacedWindow = (windowId: string) => {
    setPacedWindows((prev) => prev.filter((w) => w.id !== windowId));
  };

  const addPacedWindow = () => {
    setPacedWindows((prev) => [
      ...prev,
      {
        id: createWindowDraftId(),
        name: 'Window',
        startTime: '09:00',
        endTime: '17:00',
        minFiveHourPct: '20',
        allowRun: true,
        allowExpiringSurplus: true,
      },
    ]);
  };

  const renderProjectChips = () =>
    projects.length > 0 && (
      <div className="flex flex-wrap gap-1.5 pb-0.5">
        {projects.slice(0, 6).map((p) => (
          <button
            key={p.path}
            type="button"
            onClick={() => setCwd(p.path)}
            className={`${chipClass(cwd === p.path)} gap-1`}
          >
            <Folder className="w-3 h-3 text-amber-300/80" />
            <span>{p.name}</span>
          </button>
        ))}
      </div>
    );

  const currentTriggerSnapshot: TriggerSnapshot = {
    triggerTab,
    bucket,
    minFiveHourPct,
    requireWeeklyAvailable,
    waitForReset,
    runAtLocal,
    recurringMode,
    intervalMinutes,
    cronExpression,
    cronTimezone,
    pacedBuckets,
    pacedTimezone,
    pacedWindows,
    pacedMinDurationMin,
    pacedMaxDurationMin,
    pacedGracePeriodMin,
    pacedMaxConcurrent,
  };

  const currentActionSnapshot: ActionSnapshot = {
    actionTab,
    agent,
    cwd,
    model,
    effort,
    permissionMode,
    worktree,
    prompt,
    followUpSessionId,
    shellCommand,
    shellTimeoutSec,
    maxIssues,
    hiddenFields: hiddenActionFields,
    issueWorkerEnabled: isQuotaPaced && issueWorkerEnabled,
    iwRepo,
    iwOrder,
    iwSkipWithOpenPr,
    iwIncludeLabels,
    iwExcludeLabels,
    iwExcludeKeywords,
    iwExcludeNumbers,
    iwHiddenFields,
  };

  const buildTrigger = (): ScheduleTrigger | string => {
    if (triggerTab === 'quota_paced') {
      const enabledDrafts = pacedBuckets.filter((b) => b.enabled);
      // Orch uses the worker configured in the repository, so it takes no buckets.
      if (!isOrch && enabledDrafts.length === 0) {
        return 'Enable at least one quota bucket.';
      }
      const existingBucketIds = new Set<string>(
        editingJob?.trigger.kind === 'quota_paced'
          ? editingJob.trigger.buckets.map((b) => b.bucket)
          : [],
      );
      const bucketsToInclude = (isOrch ? [] : pacedBuckets).filter(
        (b) =>
          b.enabled ||
          existingBucketIds.has(b.bucket) ||
          b.model.trim() !== '' ||
          b.effort !== '' ||
          b.maxConcurrent !== undefined ||
          (b.priority.trim() !== '' && b.priority.trim() !== '1'),
      );
      const buckets: QuotaPacedBucketConfig[] = [];
      for (const draft of bucketsToInclude) {
        const prioNum = draft.priority.trim() === '' ? 1 : Number(draft.priority);
        if (!Number.isFinite(prioNum) || prioNum <= 0 || prioNum > 100) {
          return `Priority for ${draft.bucket} must be between 1 and 100.`;
        }
        const trimmedModel = draft.model.trim();
        if (trimmedModel && (trimmedModel.startsWith('-') || /\s/.test(trimmedModel))) {
          return `Model for ${draft.bucket} cannot start with "-" or contain spaces.`;
        }
        buckets.push({
          bucket: draft.bucket,
          enabled: draft.enabled,
          priority: prioNum,
          ...(trimmedModel ? { model: trimmedModel } : {}),
          ...(draft.effort ? { effort: draft.effort } : {}),
          ...(draft.maxConcurrent !== undefined ? { maxConcurrent: draft.maxConcurrent } : {}),
        });
      }

      const windows: QuotaPacedTimeWindow[] = [];
      for (let i = 0; i < pacedWindows.length; i++) {
        const w = pacedWindows[i];
        const label = w.name.trim() || `Window ${i + 1}`;
        if (!TIME_HHMM_RE.test(w.startTime.trim())) {
          return `${label}: start time must be HH:MM (00:00–23:59).`;
        }
        if (!TIME_HHMM_RE.test(w.endTime.trim())) {
          return `${label}: end time must be HH:MM (00:00–23:59).`;
        }
        const minPct = Number(w.minFiveHourPct);
        if (w.minFiveHourPct.trim() === '' || !Number.isFinite(minPct) || minPct < 0 || minPct > 100) {
          return `${label}: min 5h quota must be between 0 and 100%.`;
        }
        windows.push({
          ...(w.name.trim() ? { name: w.name.trim() } : {}),
          startTime: w.startTime.trim(),
          endTime: w.endTime.trim(),
          minFiveHourPct: minPct,
          allowRun: w.allowRun,
          allowExpiringSurplus: w.allowExpiringSurplus,
          ...(w.days !== undefined ? { days: w.days } : {}),
          ...(w.minWeeklyPct !== undefined ? { minWeeklyPct: w.minWeeklyPct } : {}),
          ...(w.expiringThresholdMs !== undefined ? { expiringThresholdMs: w.expiringThresholdMs } : {}),
          ...(w.maxDurationMs !== undefined ? { maxDurationMs: w.maxDurationMs } : {}),
        });
      }

      const minDurMin = Number(pacedMinDurationMin);
      if (pacedMinDurationMin.trim() === '' || !Number.isFinite(minDurMin) || minDurMin < 1 || minDurMin > 720) {
        return 'Min duration must be between 1 and 720 minutes.';
      }
      const maxDurMin = Number(pacedMaxDurationMin);
      if (pacedMaxDurationMin.trim() === '' || !Number.isFinite(maxDurMin) || maxDurMin < 1 || maxDurMin > 720) {
        return 'Max duration must be between 1 and 720 minutes.';
      }
      if (minDurMin > maxDurMin) {
        return 'Min duration must not exceed max duration.';
      }
      const graceMin = Number(pacedGracePeriodMin);
      const graceMs = Math.round(graceMin * 60_000);
      if (pacedGracePeriodMin.trim() === '' || !Number.isFinite(graceMin) || graceMs < 10_000 || graceMs > 1_800_000) {
        return 'Grace period must be between 10 seconds and 30 minutes.';
      }
      const maxConc = Number(pacedMaxConcurrent);
      if (pacedMaxConcurrent.trim() === '' || !Number.isInteger(maxConc) || maxConc < 1 || maxConc > 10) {
        return 'Max concurrent must be an integer between 1 and 10.';
      }

      return {
        kind: 'quota_paced',
        buckets,
        ...(pacedTimezone.trim() ? { timezone: pacedTimezone.trim() } : {}),
        ...(windows.length > 0 ? { windows } : {}),
        minDurationMs: Math.round(minDurMin * 60_000),
        maxDurationMs: Math.round(maxDurMin * 60_000),
        gracePeriodMs: graceMs,
        maxConcurrentGlobal: maxConc,
      };
    }
    if (triggerTab === 'quota_ready') {
      const trimmedPct = minFiveHourPct.trim();
      let parsedPct: number | undefined;
      if (trimmedPct !== '') {
        const pct = Number(trimmedPct);
        if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
          return 'Minimum 5h quota must be between 0 and 100%.';
        }
        parsedPct = pct;
      }
      return {
        kind: 'quota_ready',
        bucket,
        ...(parsedPct !== undefined ? { minFiveHourPct: parsedPct } : {}),
        ...(requireWeeklyAvailable !== undefined ? { requireWeeklyAvailable } : {}),
        ...(waitForReset !== undefined ? { waitForReset } : {}),
      };
    }
    if (triggerTab === 'at') {
      const iso = parseDateTimeLocalToIso(runAtLocal);
      if (!iso) return 'Choose a valid date and time.';
      return { kind: 'at', runAt: iso };
    }
    if (recurringMode === 'interval') {
      const mins = Number(intervalMinutes);
      if (!Number.isFinite(mins) || mins < 1) {
        return 'Interval must be at least 1 minute.';
      }
      return { kind: 'interval', everyMs: Math.round(mins * 60_000) };
    }
    const expr = cronExpression.trim();
    if (!expr) return 'Enter a 5-field cron expression.';
    return {
      kind: 'cron',
      expression: expr,
      ...(cronTimezone.trim() ? { timezone: cronTimezone.trim() } : {}),
    };
  };

  const buildAction = (): ScheduleAction | string => {
    if (actionTab === 'orch') {
      if (!cwd.trim()) return 'Choose or enter a repository path.';
      return { kind: 'orch', cwd: cwd.trim(), maxIssues };
    }
    if (actionTab === 'new_session' || isQuotaPaced) {
      if (!cwd.trim()) return 'Choose or enter a project folder path.';
      const useIssueWorker = isQuotaPaced && issueWorkerEnabled;
      if (!useIssueWorker && !prompt.trim()) {
        return 'Enter a prompt for the scheduled session.';
      }

      const buildIssueWorkerPayload = (enabled: boolean): ScheduleIssueWorkerConfig | string => {
        const trimmedRepo = iwRepo.trim();
        if (enabled && trimmedRepo && !GH_REPO_RE.test(trimmedRepo)) {
          return 'Repository must be in "owner/name" format.';
        }
        const includeLabels = parseCommaList(iwIncludeLabels);
        const excludeLabels = parseCommaList(iwExcludeLabels);
        const excludeKeywords = parseCommaList(iwExcludeKeywords);
        const excludeNumbers = parseIssueNumberList(iwExcludeNumbers);
        return {
          enabled,
          order: iwOrder,
          skipWithOpenPr: iwSkipWithOpenPr,
          ...(trimmedRepo && GH_REPO_RE.test(trimmedRepo) ? { repo: trimmedRepo } : {}),
          ...(includeLabels.length > 0 ? { includeLabels } : {}),
          ...(excludeLabels.length > 0 ? { excludeLabels } : {}),
          ...(excludeKeywords.length > 0 ? { excludeKeywords } : {}),
          ...(excludeNumbers.length > 0 ? { excludeNumbers } : {}),
          ...(iwHiddenFields.assignee !== undefined ? { assignee: iwHiddenFields.assignee } : {}),
          ...(iwHiddenFields.milestone !== undefined ? { milestone: iwHiddenFields.milestone } : {}),
          ...(iwHiddenFields.promptTemplate !== undefined
            ? { promptTemplate: iwHiddenFields.promptTemplate }
            : {}),
          ...(iwHiddenFields.noIssueRetryMs !== undefined
            ? { noIssueRetryMs: iwHiddenFields.noIssueRetryMs }
            : {}),
        };
      };

      let issueWorker: ScheduleIssueWorkerConfig | undefined;
      if (useIssueWorker) {
        const built = buildIssueWorkerPayload(true);
        if (typeof built === 'string') return built;
        issueWorker = built;
      } else if (editingJob?.action.kind === 'new_session' && editingJob.action.issueWorker) {
        const built = buildIssueWorkerPayload(false);
        if (typeof built === 'string') return built;
        issueWorker = built;
      }

      const firstEnabledBucket = pacedBuckets.find((b) => b.enabled);
      const resolvedAgent: AgentType = isQuotaPaced && firstEnabledBucket
        ? agentForQuotaBucket(firstEnabledBucket.bucket)
        : agent;

      return {
        kind: 'new_session',
        cwd: cwd.trim(),
        agent: resolvedAgent,
        prompt: prompt.trim(),
        permissionMode,
        ...(!isQuotaPaced && model.trim() ? { model: model.trim() } : {}),
        ...(!isQuotaPaced && effort && availableEfforts.includes(effort) ? { effort } : {}),
        ...(isQuotaPaced && model.trim() ? { model: model.trim() } : {}),
        ...(isQuotaPaced && effort ? { effort } : {}),
        ...(hiddenActionFields.safeMode !== undefined
          ? { safeMode: hiddenActionFields.safeMode }
          : {}),
        ...(worktree !== undefined ? { worktree } : {}),
        ...(hiddenActionFields.browserTools !== undefined
          ? { browserTools: hiddenActionFields.browserTools }
          : {}),
        ...(hiddenActionFields.disableSkills !== undefined
          ? { disableSkills: hiddenActionFields.disableSkills }
          : {}),
        ...(resolvedAgent === 'native' && hiddenActionFields.billingMode !== undefined
          ? { billingMode: hiddenActionFields.billingMode }
          : {}),
        ...(issueWorker !== undefined ? { issueWorker } : {}),
      };
    }
    if (actionTab === 'follow_up') {
      if (!followUpSessionId.trim()) return 'Select or enter a target session ID.';
      if (!prompt.trim()) return 'Enter a follow-up prompt.';
      return {
        kind: 'follow_up',
        sessionId: followUpSessionId.trim(),
        prompt: prompt.trim(),
      };
    }
    if (!cwd.trim()) return 'Choose or enter a working directory.';
    if (!shellCommand.trim()) return 'Enter a shell command to execute.';
    const timeoutSec = Number(shellTimeoutSec);
    if (shellTimeoutSec.trim() && (!Number.isFinite(timeoutSec) || timeoutSec < 1 || timeoutSec > 1800)) {
      return 'Timeout must be between 1 and 1800 seconds.';
    }
    return {
      kind: 'shell',
      cwd: cwd.trim(),
      command: shellCommand.trim(),
      ...(shellTimeoutSec.trim() ? { timeoutMs: Math.round(timeoutSec * 1000) } : {}),
    };
  };

  const handleSubmit = async () => {
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError('Schedule name is required.');
      return;
    }

    const triggerChanged =
      !editingJob ||
      !initialTriggerRef.current ||
      !triggerSnapshotsEqual(currentTriggerSnapshot, initialTriggerRef.current) ||
      // Paced buckets depend on the action: switching to or from orch rewrites the trigger.
      (isQuotaPaced && isOrch !== (editingJob.action.kind === 'orch'));
    const actionChanged =
      !editingJob ||
      !initialActionRef.current ||
      !actionSnapshotsEqual(currentActionSnapshot, initialActionRef.current);

    let trigger: ScheduleTrigger | undefined;
    if (triggerChanged) {
      const builtTrigger = buildTrigger();
      if (typeof builtTrigger === 'string') {
        setError(builtTrigger);
        return;
      }
      trigger = builtTrigger;
    }

    let action: ScheduleAction | undefined;
    if (actionChanged) {
      const builtAction = buildAction();
      if (typeof builtAction === 'string') {
        setError(builtAction);
        return;
      }
      action = builtAction;
    }

    setSubmitting(true);
    setError(null);
    try {
      let saved: ScheduleJob;
      if (editingJob) {
        const patch: UpdateScheduleRequest = {};
        if (trimmedName !== editingJob.name) patch.name = trimmedName;
        if (triggerChanged && trigger) patch.trigger = trigger;
        if (actionChanged && action) patch.action = action;
        if (missedPolicy !== editingJob.missedPolicy) patch.missedPolicy = missedPolicy;
        if (Object.keys(patch).length === 0) {
          onSaved?.(editingJob);
          onClose();
          return;
        }
        saved = await onUpdate(editingJob.id, patch);
      } else {
        saved = await onCreate({
          name: trimmedName,
          trigger: trigger!,
          action: action!,
          missedPolicy,
        });
      }
      onSaved?.(saved);
      onClose();
    } catch (err) {
      setError((err as Error).message || 'Failed to save schedule.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <BottomSheet
      open={open}
      onClose={onClose}
      title={editingJob ? 'Edit Schedule' : 'New Schedule'}
      subtitle="Run an agent prompt, shell command or orch automatically"
      bodyClassName="space-y-4"
      footer={
        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="min-h-11 rounded-xl bg-white/[0.06] hover:bg-white/[0.1] px-4 text-sm font-medium text-zinc-200 transition-colors"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={submitting}
            onClick={() => void handleSubmit()}
            className="min-h-11 rounded-xl bg-accent hover:bg-accent-soft disabled:opacity-50 px-5 text-sm font-semibold text-white transition-colors"
          >
            {submitting ? 'Saving...' : editingJob ? 'Save changes' : 'Create schedule'}
          </button>
        </div>
      }
    >
      {error && (
        <div
          ref={errorRef}
          role="alert"
          className="rounded-xl bg-red-500/15 border border-red-500/30 px-3 py-2.5 text-xs text-red-200"
        >
          {error}
        </div>
      )}

      <div className="space-y-1.5">
        <label htmlFor="schedule-name" className={LABEL_CLASS}>
          Name
        </label>
        <input
          id="schedule-name"
          type="text"
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Morning PR triage"
          className={INPUT_CLASS}
        />
      </div>

      {/* Trigger */}
      <section className="space-y-2.5 rounded-2xl bg-[#111113] border border-white/[0.06] p-3.5">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-zinc-200">
          <CalendarClock className="w-4 h-4 text-accent-soft" />
          <span>Trigger</span>
        </div>

        <div role="tablist" aria-label="Trigger type" className="grid grid-cols-2 sm:grid-cols-4 gap-1.5">
          {(
            [
              { id: 'quota_ready', label: 'Quota reset' },
              { id: 'at', label: 'One-shot' },
              { id: 'recurring', label: 'Recurring' },
              { id: 'quota_paced', label: 'Quota paced' },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={triggerTab === tab.id}
              onClick={() => handleSelectTriggerTab(tab.id)}
              className={chipClass(triggerTab === tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {triggerTab === 'quota_paced' && (
          <div className="space-y-4 pt-1">
            {/* Buckets pool */}
            {isOrch ? (
              <p className="rounded-xl bg-[#0a0a0b] border border-white/[0.08] px-3 py-2 text-[11px] text-zinc-400">
                Orch uses the worker configured in the repository. Quota pacing only decides when
                to start it.
              </p>
            ) : (
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <p className={LABEL_CLASS}>Quota buckets pool</p>
                  <span className="text-[11px] text-zinc-500">Lower priority number = preferred</span>
                </div>
                <div className="space-y-2">
                  {pacedBuckets.map((entry) => {
                    const bucketAgent = agentForQuotaBucket(entry.bucket);
                    const bucketModelOptions = visibleModels(modelsByAgent[bucketAgent], entry.model);
                    const datalistId = `paced-model-${entry.bucket.replace(/[^a-z0-9]/gi, '-')}`;
                    return (
                      <div
                        key={entry.bucket}
                        className={`rounded-xl border p-2.5 space-y-2 transition-colors ${
                          entry.enabled
                            ? 'bg-[#0a0a0b] border-white/[0.12]'
                            : 'bg-[#0a0a0b]/50 border-white/[0.05] opacity-75'
                        }`}
                      >
                        <div className="flex items-center justify-between gap-2 flex-wrap">
                          <label className="inline-flex items-center gap-2 text-xs font-mono font-medium text-zinc-100 cursor-pointer min-h-9">
                            <input
                              type="checkbox"
                              checked={entry.enabled}
                              aria-label={`Enable ${entry.bucket} bucket`}
                              onChange={(e) =>
                                updatePacedBucket(entry.bucket, { enabled: e.target.checked })
                              }
                              className="h-4 w-4 rounded accent-accent"
                            />
                            <span>{entry.bucket}</span>
                          </label>
                          <div className="flex items-center gap-1.5">
                            <label
                              htmlFor={`paced-prio-${entry.bucket}`}
                              className="text-[11px] text-zinc-400"
                            >
                              Priority
                            </label>
                            <input
                              id={`paced-prio-${entry.bucket}`}
                              type="number"
                              min={1}
                              max={100}
                              disabled={!entry.enabled}
                              value={entry.priority}
                              aria-label={`${entry.bucket} priority`}
                              onChange={(e) =>
                                updatePacedBucket(entry.bucket, { priority: e.target.value })
                              }
                              className="w-16 min-h-9 rounded-lg bg-[#111113] border border-white/[0.1] px-2 text-xs text-zinc-100 tabular-nums disabled:opacity-50"
                            />
                          </div>
                        </div>

                        {entry.enabled && (
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                            <div className="space-y-1">
                              <label
                                htmlFor={`paced-model-input-${entry.bucket}`}
                                className="text-[11px] text-zinc-400"
                              >
                                Model (optional)
                              </label>
                              <input
                                id={`paced-model-input-${entry.bucket}`}
                                type="text"
                                list={bucketModelOptions.length > 0 ? datalistId : undefined}
                                value={entry.model}
                                aria-label={`${entry.bucket} model`}
                                onChange={(e) =>
                                  updatePacedBucket(entry.bucket, { model: e.target.value })
                                }
                                placeholder={DEFAULT_MODEL_TITLE}
                                className="w-full min-h-10 rounded-lg bg-[#111113] border border-white/[0.1] px-2.5 text-xs text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-white/[0.25]"
                              />
                              {bucketModelOptions.length > 0 && (
                                <datalist id={datalistId}>
                                  {bucketModelOptions.map((m) => (
                                    <option key={m.value} value={m.value}>
                                      {m.label}
                                    </option>
                                  ))}
                                </datalist>
                              )}
                            </div>
                            <div className="space-y-1">
                              <label
                                htmlFor={`paced-effort-${entry.bucket}`}
                                className="text-[11px] text-zinc-400"
                              >
                                Effort
                              </label>
                              <select
                                id={`paced-effort-${entry.bucket}`}
                                value={entry.effort}
                                aria-label={`${entry.bucket} effort`}
                                onChange={(e) =>
                                  updatePacedBucket(entry.bucket, {
                                    effort: e.target.value as EffortLevel | '',
                                  })
                                }
                                className="w-full min-h-10 rounded-lg bg-[#111113] border border-white/[0.1] px-2.5 text-xs text-zinc-100 focus:outline-none focus:border-white/[0.25]"
                              >
                                <option value="">auto</option>
                                {PACED_EFFORT_OPTIONS.map((lv) => (
                                  <option key={lv} value={lv}>
                                    {lv}
                                  </option>
                                ))}
                              </select>
                            </div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Time windows */}
            <div className="space-y-2 pt-2 border-t border-white/[0.06]">
              <div className="space-y-1.5">
                <label htmlFor="paced-timezone" className={LABEL_CLASS}>
                  Timezone (IANA)
                </label>
                <input
                  id="paced-timezone"
                  type="text"
                  value={pacedTimezone}
                  onChange={(e) => setPacedTimezone(e.target.value)}
                  placeholder="UTC"
                  className={INPUT_CLASS}
                />
              </div>

              <div className="flex items-center justify-between gap-2 flex-wrap pt-1">
                <p className={LABEL_CLASS}>Time windows</p>
                <div className="flex items-center gap-1.5 flex-wrap">
                  <button
                    type="button"
                    onClick={() => setPacedWindows(windowsToDrafts(DAY_NIGHT_WINDOWS))}
                    className={chipClass(false)}
                  >
                    Preset: Day/Night
                  </button>
                  <button
                    type="button"
                    onClick={addPacedWindow}
                    className={`${chipClass(false)} gap-1`}
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>Add window</span>
                  </button>
                </div>
              </div>

              {pacedWindows.length === 0 ? (
                <p className="text-[11px] text-zinc-500">
                  No time windows configured. Use Preset: Day/Night or add a custom window.
                </p>
              ) : (
                <div className="space-y-2">
                  {pacedWindows.map((w, idx) => (
                    <div
                      key={w.id}
                      className="rounded-xl bg-[#0a0a0b] border border-white/[0.08] p-2.5 space-y-2"
                    >
                      <div className="flex items-center gap-2">
                        <input
                          type="text"
                          value={w.name}
                          aria-label={`Window ${idx + 1} name`}
                          onChange={(e) => updatePacedWindow(w.id, { name: e.target.value })}
                          placeholder="Window name"
                          className="flex-1 min-w-0 min-h-10 rounded-lg bg-[#111113] border border-white/[0.1] px-2.5 text-xs text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus:border-white/[0.25]"
                        />
                        <button
                          type="button"
                          aria-label={`Remove window ${w.name.trim() || idx + 1}`}
                          onClick={() => removePacedWindow(w.id)}
                          className="w-10 h-10 shrink-0 inline-flex items-center justify-center rounded-lg bg-white/[0.05] hover:bg-red-500/20 text-zinc-400 hover:text-red-300 transition-colors"
                        >
                          <X className="w-4 h-4" />
                        </button>
                      </div>

                      <div className="grid grid-cols-3 gap-2">
                        <div className="space-y-1">
                          <label className="text-[10px] text-zinc-500">Start</label>
                          <input
                            type="time"
                            value={w.startTime}
                            aria-label={`Window ${idx + 1} start`}
                            onChange={(e) => updatePacedWindow(w.id, { startTime: e.target.value })}
                            className="w-full min-h-10 rounded-lg bg-[#111113] border border-white/[0.1] px-2 text-xs text-zinc-100"
                          />
                        </div>
                        <div className="space-y-1">
                          <label className="text-[10px] text-zinc-500">End</label>
                          <input
                            type="time"
                            value={w.endTime}
                            aria-label={`Window ${idx + 1} end`}
                            onChange={(e) => updatePacedWindow(w.id, { endTime: e.target.value })}
                            className="w-full min-h-10 rounded-lg bg-[#111113] border border-white/[0.1] px-2 text-xs text-zinc-100"
                          />
                        </div>
                        <div className="space-y-1">
                          <label className="text-[10px] text-zinc-500">Min 5h %</label>
                          <input
                            type="number"
                            min={0}
                            max={100}
                            value={w.minFiveHourPct}
                            aria-label={`Window ${idx + 1} min 5h %`}
                            onChange={(e) =>
                              updatePacedWindow(w.id, { minFiveHourPct: e.target.value })
                            }
                            className="w-full min-h-10 rounded-lg bg-[#111113] border border-white/[0.1] px-2 text-xs text-zinc-100 tabular-nums"
                          />
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                        <div className="flex items-center gap-2">
                          <ToggleSwitch
                            checked={w.allowRun}
                            label={`Window ${idx + 1} allow run`}
                            onClick={() => updatePacedWindow(w.id, { allowRun: !w.allowRun })}
                          />
                          <span className="text-[11px] text-zinc-300">Allow run</span>
                        </div>
                        <div className="flex items-center gap-2">
                          <ToggleSwitch
                            checked={w.allowExpiringSurplus}
                            label={`Window ${idx + 1} drain expiring`}
                            onClick={() =>
                              updatePacedWindow(w.id, {
                                allowExpiringSurplus: !w.allowExpiringSurplus,
                              })
                            }
                          />
                          <span className="text-[11px] text-zinc-300">Drain expiring</span>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Duration & Concurrency */}
            <div className="grid grid-cols-2 gap-2.5 pt-2 border-t border-white/[0.06]">
              <div className="space-y-1">
                <label htmlFor="paced-min-duration" className={LABEL_CLASS}>
                  Min duration (min)
                </label>
                <input
                  id="paced-min-duration"
                  type="number"
                  min={1}
                  max={720}
                  value={pacedMinDurationMin}
                  onChange={(e) => setPacedMinDurationMin(e.target.value)}
                  className={INPUT_CLASS}
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="paced-max-duration" className={LABEL_CLASS}>
                  Max duration (min)
                </label>
                <input
                  id="paced-max-duration"
                  type="number"
                  min={1}
                  max={720}
                  value={pacedMaxDurationMin}
                  onChange={(e) => setPacedMaxDurationMin(e.target.value)}
                  className={INPUT_CLASS}
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="paced-grace-period" className={LABEL_CLASS}>
                  Grace period (min)
                </label>
                <input
                  id="paced-grace-period"
                  type="number"
                  min={0.2}
                  max={30}
                  step="any"
                  value={pacedGracePeriodMin}
                  onChange={(e) => setPacedGracePeriodMin(e.target.value)}
                  className={INPUT_CLASS}
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="paced-max-concurrent" className={LABEL_CLASS}>
                  Max concurrent
                </label>
                <input
                  id="paced-max-concurrent"
                  type="number"
                  min={1}
                  max={10}
                  value={pacedMaxConcurrent}
                  onChange={(e) => setPacedMaxConcurrent(e.target.value)}
                  className={INPUT_CLASS}
                />
              </div>
            </div>
          </div>
        )}

        {triggerTab === 'quota_ready' && (
          <div className="space-y-3 pt-1">
            <div className="space-y-1.5">
              <label htmlFor="schedule-bucket" className={LABEL_CLASS}>
                Quota bucket
              </label>
              <select
                id="schedule-bucket"
                value={bucket}
                onChange={(e) => setBucket(e.target.value as QuotaBucketId)}
                className={INPUT_CLASS}
              >
                {QUOTA_BUCKET_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1.5">
              <label htmlFor="schedule-min-five-hour" className={LABEL_CLASS}>
                Minimum 5h quota remaining (%)
              </label>
              <input
                id="schedule-min-five-hour"
                type="number"
                min={0}
                max={100}
                value={minFiveHourPct}
                onChange={(e) => setMinFiveHourPct(e.target.value)}
                placeholder="20"
                className={INPUT_CLASS}
              />
            </div>

            <div className="flex items-center justify-between gap-3 py-1">
              <div className="min-w-0">
                <p className="text-xs font-medium text-zinc-200">Require weekly quota available</p>
                <p className="text-[11px] text-zinc-500">Wait if the 7-day limit is exhausted.</p>
              </div>
              <ToggleSwitch
                checked={requireWeeklyAvailable !== false}
                label="Require weekly quota available"
                onClick={() => setRequireWeeklyAvailable((v) => !(v !== false))}
              />
            </div>

            <div className="flex items-center justify-between gap-3 py-1">
              <div className="min-w-0">
                <p className="text-xs font-medium text-zinc-200">Wait for reset</p>
                <p className="text-[11px] text-zinc-500">
                  When off, runs as soon as quota meets the threshold; when on, waits for the next reset window.
                </p>
              </div>
              <ToggleSwitch
                checked={waitForReset !== false}
                label="Wait for reset"
                onClick={() => setWaitForReset((v) => !(v !== false))}
              />
            </div>
          </div>
        )}

        {triggerTab === 'at' && (
          <div className="space-y-2.5 pt-1">
            <div className="flex flex-wrap gap-1.5">
              <button
                type="button"
                onClick={() => setRunAtLocal(addMinutesLocalInput(30))}
                className={chipClass(false)}
              >
                +30m
              </button>
              <button
                type="button"
                onClick={() => setRunAtLocal(addMinutesLocalInput(120))}
                className={chipClass(false)}
              >
                +2h
              </button>
              <button
                type="button"
                onClick={() => setRunAtLocal(tomorrowAtLocalInput(9, 0))}
                className={chipClass(false)}
              >
                Tomorrow 09:00
              </button>
            </div>
            <div className="space-y-1.5">
              <label htmlFor="schedule-run-at" className={LABEL_CLASS}>
                Date & time
              </label>
              <input
                id="schedule-run-at"
                type="datetime-local"
                value={runAtLocal}
                onChange={(e) => setRunAtLocal(e.target.value)}
                className={INPUT_CLASS}
              />
            </div>
          </div>
        )}

        {triggerTab === 'recurring' && (
          <div className="space-y-3 pt-1">
            <div className="grid grid-cols-2 gap-1.5">
              <button
                type="button"
                aria-pressed={recurringMode === 'interval'}
                onClick={() => setRecurringMode('interval')}
                className={chipClass(recurringMode === 'interval')}
              >
                Interval
              </button>
              <button
                type="button"
                aria-pressed={recurringMode === 'cron'}
                onClick={() => setRecurringMode('cron')}
                className={chipClass(recurringMode === 'cron')}
              >
                Cron
              </button>
            </div>

            {recurringMode === 'interval' ? (
              <div className="space-y-2.5">
                <div className="flex flex-wrap gap-1.5">
                  {INTERVAL_PRESETS.map((preset) => (
                    <button
                      key={preset.label}
                      type="button"
                      onClick={() => setIntervalMinutes(String(preset.minutes))}
                      className={chipClass(Number(intervalMinutes) === preset.minutes)}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
                <div className="space-y-1.5">
                  <label htmlFor="schedule-interval-min" className={LABEL_CLASS}>
                    Every (minutes)
                  </label>
                  <input
                    id="schedule-interval-min"
                    type="number"
                    min={1}
                    value={intervalMinutes}
                    onChange={(e) => setIntervalMinutes(e.target.value)}
                    className={INPUT_CLASS}
                  />
                </div>
              </div>
            ) : (
              <div className="space-y-2.5">
                <div className="flex flex-wrap gap-1.5">
                  {CRON_PRESETS.map((preset) => (
                    <button
                      key={preset.label}
                      type="button"
                      onClick={() => setCronExpression(preset.expression)}
                      className={chipClass(cronExpression.trim() === preset.expression)}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
                <div className="space-y-1.5">
                  <label htmlFor="schedule-cron" className={LABEL_CLASS}>
                    Cron expression (5 fields)
                  </label>
                  <input
                    id="schedule-cron"
                    type="text"
                    value={cronExpression}
                    onChange={(e) => setCronExpression(e.target.value)}
                    placeholder="30 8 * * *"
                    className={`${INPUT_CLASS} font-mono`}
                  />
                </div>
                <div className="space-y-1.5">
                  <label htmlFor="schedule-timezone" className={LABEL_CLASS}>
                    Timezone (optional IANA)
                  </label>
                  <input
                    id="schedule-timezone"
                    type="text"
                    value={cronTimezone}
                    onChange={(e) => setCronTimezone(e.target.value)}
                    placeholder="Europe/Rome"
                    className={INPUT_CLASS}
                  />
                </div>
              </div>
            )}
          </div>
        )}
      </section>

      {/* Action */}
      <section className="space-y-2.5 rounded-2xl bg-[#111113] border border-white/[0.06] p-3.5">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-zinc-200">
          <Zap className="w-4 h-4 text-accent-soft" />
          <span>Action</span>
        </div>

        <div role="tablist" aria-label="Action type" className="grid grid-cols-2 sm:grid-cols-4 gap-1.5">
          {(
            [
              { id: 'new_session', label: 'New session' },
              { id: 'follow_up', label: 'Follow-up' },
              { id: 'shell', label: 'Shell' },
              { id: 'orch', label: 'Orch' },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={actionTab === tab.id}
              disabled={isQuotaPaced && (tab.id === 'follow_up' || tab.id === 'shell')}
              onClick={() => setActionTab(tab.id)}
              className={`${chipClass(actionTab === tab.id)} disabled:opacity-40 disabled:cursor-not-allowed`}
            >
              {tab.label}
            </button>
          ))}
        </div>
        {isQuotaPaced && (
          <p className="text-[11px] text-zinc-500">
            Quota paced only supports New session and Orch.
          </p>
        )}

        {isOrch && (
          <div className="space-y-3 pt-1">
            <div className="space-y-1.5">
              <label htmlFor="schedule-orch-cwd" className={LABEL_CLASS}>
                Repository *
              </label>
              {renderProjectChips()}
              <input
                id="schedule-orch-cwd"
                type="text"
                required
                value={cwd}
                onChange={(e) => setCwd(e.target.value)}
                placeholder="/path/to/project"
                className={INPUT_CLASS}
              />
            </div>

            <div className="space-y-1.5">
              <p className={LABEL_CLASS}>Max issues / run</p>
              <div role="group" aria-label="Max issues / run" className="flex items-center gap-2">
                <button
                  type="button"
                  aria-label="Decrease max issues"
                  disabled={maxIssues <= MIN_ORCH_ISSUES}
                  onClick={() => setMaxIssues((n) => Math.max(MIN_ORCH_ISSUES, n - 1))}
                  className={`${chipClass(false)} min-h-11 min-w-11 disabled:opacity-40`}
                >
                  −
                </button>
                <output
                  aria-label="Max issues value"
                  className="min-w-10 text-center text-sm tabular-nums text-zinc-100"
                >
                  {maxIssues}
                </output>
                <button
                  type="button"
                  aria-label="Increase max issues"
                  disabled={maxIssues >= MAX_ORCH_ISSUES}
                  onClick={() => setMaxIssues((n) => Math.min(MAX_ORCH_ISSUES, n + 1))}
                  className={`${chipClass(false)} min-h-11 min-w-11 disabled:opacity-40`}
                >
                  +
                </button>
              </div>
              <p className="text-[11px] text-zinc-500">
                {`Runs \`orch run --max ${maxIssues}\` using .agents/orchestrator.toml from origin's default branch.`}
              </p>
            </div>
          </div>
        )}

        {!isOrch && (actionTab === 'new_session' || isQuotaPaced) && (
          <div className="space-y-3 pt-1">
            <div className="space-y-1.5">
              <label htmlFor="schedule-cwd" className={LABEL_CLASS}>
                Project folder
              </label>
              {renderProjectChips()}
              <input
                id="schedule-cwd"
                type="text"
                value={cwd}
                onChange={(e) => setCwd(e.target.value)}
                placeholder="/path/to/project"
                className={INPUT_CLASS}
              />
            </div>

            {isQuotaPaced ? (
              <p className="text-[11px] text-zinc-400 italic">
                Agent is chosen dynamically by the quota planner
              </p>
            ) : (
              <>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="space-y-1.5">
                    <label htmlFor="schedule-agent" className={LABEL_CLASS}>
                      Agent
                    </label>
                    <select
                      id="schedule-agent"
                      value={agent}
                      onChange={(e) => {
                        const nextAgent = e.target.value as AgentType;
                        setAgent(nextAgent);
                        setModel('');
                        setEffort('');
                        if (nextAgent !== 'native') {
                          setHiddenActionFields((prev) => {
                            if (prev.billingMode === undefined) return prev;
                            const { billingMode: _dropped, ...rest } = prev;
                            return rest;
                          });
                        }
                      }}
                      className={INPUT_CLASS}
                    >
                      {AGENT_ORDER.map((a) => (
                        <option key={a} value={a}>
                          {agentMeta(a).label}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="space-y-1.5">
                    <label htmlFor="schedule-model" className={LABEL_CLASS}>
                      Model (optional)
                    </label>
                    <input
                      id="schedule-model"
                      type="text"
                      list="schedule-model-options"
                      value={model}
                      onChange={(e) => setModel(e.target.value)}
                      placeholder={DEFAULT_MODEL_TITLE}
                      className={INPUT_CLASS}
                    />
                    {!model.trim() && (
                      <p className="text-xs text-zinc-500">
                        {defaultModelDescription(modelsByAgent[agent])}
                      </p>
                    )}
                    {modelOptions.length > 0 && (
                      <datalist id="schedule-model-options">
                        {modelOptions.map((m) => (
                          <option key={m.value} value={m.value}>
                            {m.label}
                          </option>
                        ))}
                      </datalist>
                    )}
                  </div>
                </div>

                {availableEfforts.length > 0 && (
                  <div className="space-y-1.5">
                    <label htmlFor="schedule-effort" className={LABEL_CLASS}>
                      Effort (optional)
                    </label>
                    <select
                      id="schedule-effort"
                      value={effort}
                      onChange={(e) => setEffort(e.target.value as EffortLevel | '')}
                      className={INPUT_CLASS}
                    >
                      <option value="">Default</option>
                      {availableEfforts.map((lv) => (
                        <option key={lv} value={lv}>
                          {lv}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
              </>
            )}

            <div className="flex items-center justify-between gap-3 py-1">
              <div className="min-w-0">
                <p className="text-xs font-medium text-zinc-200">Use isolated git worktree</p>
                <p className="text-[11px] text-zinc-500">
                  Run each session in its own branch/worktree to avoid conflicts.
                </p>
              </div>
              <ToggleSwitch
                checked={Boolean(worktree)}
                label="Use isolated git worktree"
                onClick={() => setWorktree((v) => !Boolean(v))}
              />
            </div>

            {isQuotaPaced && (
              <div className="rounded-xl bg-[#0a0a0b] border border-white/[0.08] p-3 space-y-3">
                <div className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-xs font-semibold text-zinc-200">
                      Enable GitHub Issue Worker
                    </p>
                    <p className="text-[11px] text-zinc-500">
                      Automatically pick the next eligible GitHub issue for each run.
                    </p>
                  </div>
                  <ToggleSwitch
                    checked={issueWorkerEnabled}
                    label="Enable GitHub Issue Worker"
                    onClick={() => setIssueWorkerEnabled((v) => !v)}
                  />
                </div>

                {issueWorkerEnabled && (
                  <div className="space-y-2.5 pt-2 border-t border-white/[0.06]">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      <div className="space-y-1">
                        <label htmlFor="iw-repo" className={LABEL_CLASS}>
                          Repo (optional, owner/name)
                        </label>
                        <input
                          id="iw-repo"
                          type="text"
                          value={iwRepo}
                          onChange={(e) => setIwRepo(e.target.value)}
                          placeholder="owner/name"
                          className={INPUT_CLASS}
                        />
                      </div>
                      <div className="space-y-1">
                        <label htmlFor="iw-order" className={LABEL_CLASS}>
                          Order
                        </label>
                        <select
                          id="iw-order"
                          value={iwOrder}
                          onChange={(e) => setIwOrder(e.target.value as 'oldest' | 'newest')}
                          className={INPUT_CLASS}
                        >
                          <option value="oldest">Oldest</option>
                          <option value="newest">Newest</option>
                        </select>
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-3 py-0.5">
                      <p className="text-xs font-medium text-zinc-200">Skip issues with open PR</p>
                      <ToggleSwitch
                        checked={iwSkipWithOpenPr}
                        label="Skip issues with open PR"
                        onClick={() => setIwSkipWithOpenPr((v) => !v)}
                      />
                    </div>

                    <div className="space-y-1">
                      <label htmlFor="iw-include-labels" className={LABEL_CLASS}>
                        Include labels
                      </label>
                      <input
                        id="iw-include-labels"
                        type="text"
                        value={iwIncludeLabels}
                        onChange={(e) => setIwIncludeLabels(e.target.value)}
                        placeholder="bug, ready"
                        className={INPUT_CLASS}
                      />
                    </div>

                    <div className="space-y-1">
                      <label htmlFor="iw-exclude-labels" className={LABEL_CLASS}>
                        Exclude labels
                      </label>
                      <input
                        id="iw-exclude-labels"
                        type="text"
                        value={iwExcludeLabels}
                        onChange={(e) => setIwExcludeLabels(e.target.value)}
                        placeholder="wontfix, blocked"
                        className={INPUT_CLASS}
                      />
                    </div>

                    <div className="space-y-1">
                      <label htmlFor="iw-exclude-keywords" className={LABEL_CLASS}>
                        Exclude keywords
                      </label>
                      <input
                        id="iw-exclude-keywords"
                        type="text"
                        value={iwExcludeKeywords}
                        onChange={(e) => setIwExcludeKeywords(e.target.value)}
                        placeholder="manual, refactor"
                        className={INPUT_CLASS}
                      />
                    </div>

                    <div className="space-y-1">
                      <label htmlFor="iw-exclude-numbers" className={LABEL_CLASS}>
                        Exclude issue #
                      </label>
                      <input
                        id="iw-exclude-numbers"
                        type="text"
                        value={iwExcludeNumbers}
                        onChange={(e) => setIwExcludeNumbers(e.target.value)}
                        placeholder="12, 42"
                        className={INPUT_CLASS}
                      />
                    </div>
                  </div>
                )}
              </div>
            )}

            <div className="space-y-1.5">
              <label htmlFor="schedule-permission-mode" className={LABEL_CLASS}>
                Permission mode
              </label>
              <select
                id="schedule-permission-mode"
                value={permissionMode}
                onChange={(e) => setPermissionMode(e.target.value as ClaudePermissionMode)}
                className={INPUT_CLASS}
              >
                <option value="auto">Auto (default)</option>
                <option value="bypassPermissions">Bypass permissions</option>
                <option value="plan">Plan (read-only)</option>
              </select>
              {showPermissionWarning && (
                <div
                  role="status"
                  className="flex items-start gap-2 rounded-xl bg-amber-500/12 border border-amber-500/30 px-3 py-2 text-[11px] leading-snug text-amber-200"
                >
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-amber-300" />
                  <span>
                    Unattended scheduled runs in auto mode may block waiting for approval when an
                    action needs confirmation. Use bypass only for trusted prompts, or plan for
                    read-only runs.
                  </span>
                </div>
              )}
            </div>

            <div className="space-y-1.5">
              <label htmlFor="schedule-prompt" className={LABEL_CLASS}>
                {isQuotaPaced && issueWorkerEnabled ? 'Extra instructions (optional)' : 'Prompt'}
              </label>
              <textarea
                id="schedule-prompt"
                rows={4}
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                placeholder={
                  isQuotaPaced && issueWorkerEnabled
                    ? 'Optional extra guidance appended to the picked issue prompt...'
                    : 'Check open pull requests and summarize failing checks...'
                }
                className={`${INPUT_CLASS} resize-y min-h-[96px]`}
              />
            </div>
          </div>
        )}

        {!isQuotaPaced && actionTab === 'follow_up' && (
          <div className="space-y-3 pt-1">
            <div className="space-y-1.5">
              <label htmlFor="schedule-session-id" className={LABEL_CLASS}>
                Target session ID
              </label>
              <input
                id="schedule-session-id"
                type="text"
                value={followUpSessionId}
                onChange={(e) => setFollowUpSessionId(e.target.value)}
                placeholder="Active session ID"
                className={`${INPUT_CLASS} font-mono`}
              />
              <p className="text-[11px] text-zinc-500">
                Enter an active live session ID (not a saved conversation history ID).
              </p>
              {activeSessionId && (
                <button
                  type="button"
                  onClick={() => setFollowUpSessionId(activeSessionId)}
                  className={`w-full min-h-10 flex items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left text-xs transition-colors ${
                    followUpSessionId === activeSessionId
                      ? 'bg-accent/15 border-accent/40 text-accent-soft'
                      : 'bg-[#0a0a0b] border-white/[0.08] text-zinc-300 hover:bg-white/[0.04]'
                  }`}
                >
                  <span className="truncate">
                    Use current session: {activeSessionTitle || activeSessionId}
                  </span>
                  <span className="text-[10px] font-mono text-zinc-500 shrink-0">
                    {activeSessionId.slice(0, 12)}
                  </span>
                </button>
              )}
            </div>

            <div className="space-y-1.5">
              <label htmlFor="schedule-followup-prompt" className={LABEL_CLASS}>
                Follow-up prompt
              </label>
              <textarea
                id="schedule-followup-prompt"
                rows={4}
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                placeholder="Continue from where we left off..."
                className={`${INPUT_CLASS} resize-y min-h-[96px]`}
              />
            </div>
          </div>
        )}

        {!isQuotaPaced && actionTab === 'shell' && (
          <div className="space-y-3 pt-1">
            <div className="space-y-1.5">
              <label htmlFor="schedule-shell-cwd" className={LABEL_CLASS}>
                Working directory
              </label>
              <input
                id="schedule-shell-cwd"
                type="text"
                value={cwd}
                onChange={(e) => setCwd(e.target.value)}
                placeholder="/path/to/project"
                className={INPUT_CLASS}
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor="schedule-shell-cmd" className={LABEL_CLASS}>
                Command
              </label>
              <input
                id="schedule-shell-cmd"
                type="text"
                value={shellCommand}
                onChange={(e) => setShellCommand(e.target.value)}
                placeholder="npm test"
                className={`${INPUT_CLASS} font-mono`}
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor="schedule-shell-timeout" className={LABEL_CLASS}>
                Timeout (seconds)
              </label>
              <input
                id="schedule-shell-timeout"
                type="number"
                min={1}
                max={1800}
                value={shellTimeoutSec}
                onChange={(e) => setShellTimeoutSec(e.target.value)}
                className={INPUT_CLASS}
              />
            </div>
          </div>
        )}
      </section>

      {/* Missed-run policy */}
      <div className="space-y-1.5">
        <label htmlFor="schedule-missed-policy" className={LABEL_CLASS}>
          Missed-run policy
        </label>
        <select
          id="schedule-missed-policy"
          value={missedPolicy}
          onChange={(e) => setMissedPolicy(e.target.value as ScheduleMissedPolicy)}
          className={INPUT_CLASS}
        >
          <option value="skip">Skip missed</option>
          <option value="run_now">Run immediately on startup</option>
        </select>
      </div>
    </BottomSheet>
  );
}
