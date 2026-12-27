import { useEffect, useState } from 'react';
import type {
  AgentType,
  ClaudePermissionMode,
  ConversationSummary,
  CreateScheduleRequest,
  EffortLevel,
  ModelsResponse,
  ProjectInfo,
  QuotaBucketId,
  ScheduleAction,
  ScheduleJob,
  ScheduleMissedPolicy,
  ScheduleTrigger,
  UpdateScheduleRequest,
} from '@tillr/shared';
import { AlertTriangle, CalendarClock, Folder, Play, Terminal, Zap } from 'lucide-react';
import { AGENT_ORDER, agentMeta } from '../agents';
import { effortsFor } from '../effort';
import { BottomSheet } from './BottomSheet';
import { ToggleSwitch } from './ToggleSwitch';
import {
  addMinutesLocalInput,
  CRON_PRESETS,
  formatDateTimeLocalInput,
  INTERVAL_PRESETS,
  parseDateTimeLocalToIso,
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
  conversations: ConversationSummary[];
  onListModels?: (agent: AgentType) => Promise<ModelsResponse>;
  onCreate: (req: CreateScheduleRequest) => Promise<ScheduleJob>;
  onUpdate: (id: string, req: UpdateScheduleRequest) => Promise<ScheduleJob>;
  onSaved?: (job: ScheduleJob) => void;
}

type TriggerTab = 'quota_ready' | 'at' | 'recurring';
type RecurringMode = 'interval' | 'cron';
type ActionTab = 'new_session' | 'follow_up' | 'shell';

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

export function ScheduleFormSheet({
  open,
  onClose,
  editingJob,
  initial,
  projects,
  generalDir,
  conversations,
  onListModels,
  onCreate,
  onUpdate,
  onSaved,
}: ScheduleFormSheetProps) {
  const defaultCwd = generalDir ?? projects[0]?.path ?? '';

  const [name, setName] = useState('');
  const [triggerTab, setTriggerTab] = useState<TriggerTab>('quota_ready');
  const [bucket, setBucket] = useState<QuotaBucketId>('agy:gemini');
  const [minFiveHourPct, setMinFiveHourPct] = useState('20');
  const [requireWeeklyAvailable, setRequireWeeklyAvailable] = useState(true);
  const [waitForReset, setWaitForReset] = useState(true);
  const [runAtLocal, setRunAtLocal] = useState(defaultRunAtLocal);
  const [recurringMode, setRecurringMode] = useState<RecurringMode>('interval');
  const [intervalMinutes, setIntervalMinutes] = useState('60');
  const [cronExpression, setCronExpression] = useState('30 8 * * *');
  const [cronTimezone, setCronTimezone] = useState('');

  const [actionTab, setActionTab] = useState<ActionTab>('new_session');
  const [agent, setAgent] = useState<AgentType>('agy');
  const [cwd, setCwd] = useState(defaultCwd);
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState<EffortLevel | ''>('');
  const [permissionMode, setPermissionMode] = useState<ClaudePermissionMode>('auto');
  const [prompt, setPrompt] = useState('');
  const [followUpSessionId, setFollowUpSessionId] = useState('');
  const [shellCommand, setShellCommand] = useState('');
  const [shellTimeoutSec, setShellTimeoutSec] = useState('300');

  const [missedPolicy, setMissedPolicy] = useState<ScheduleMissedPolicy>('skip');
  const [modelsByAgent, setModelsByAgent] = useState<Record<string, ModelsResponse>>({});
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setSubmitting(false);

    const sourceTrigger = editingJob?.trigger ?? initial?.trigger;
    const sourceAction = editingJob?.action ?? initial?.action;
    const sourceName = editingJob?.name ?? initial?.name ?? '';
    const sourceMissed = editingJob?.missedPolicy ?? initial?.missedPolicy ?? 'skip';

    setName(sourceName);
    setMissedPolicy(sourceMissed);

    if (!sourceTrigger || sourceTrigger.kind === 'quota_ready') {
      setTriggerTab('quota_ready');
      setBucket(
        sourceTrigger?.kind === 'quota_ready' && sourceTrigger.bucket
          ? sourceTrigger.bucket
          : 'agy:gemini',
      );
      setMinFiveHourPct(
        sourceTrigger?.kind === 'quota_ready' && sourceTrigger.minFiveHourPct !== undefined
          ? String(sourceTrigger.minFiveHourPct)
          : '20',
      );
      setRequireWeeklyAvailable(
        sourceTrigger?.kind === 'quota_ready' && sourceTrigger.requireWeeklyAvailable !== undefined
          ? sourceTrigger.requireWeeklyAvailable
          : true,
      );
      setWaitForReset(
        sourceTrigger?.kind === 'quota_ready' && sourceTrigger.waitForReset !== undefined
          ? sourceTrigger.waitForReset
          : true,
      );
      setRunAtLocal(defaultRunAtLocal());
      setRecurringMode('interval');
      setIntervalMinutes('60');
      setCronExpression('30 8 * * *');
      setCronTimezone('');
    } else if (sourceTrigger.kind === 'at') {
      setTriggerTab('at');
      setRunAtLocal(
        sourceTrigger.runAt ? formatDateTimeLocalInput(sourceTrigger.runAt) || defaultRunAtLocal() : defaultRunAtLocal(),
      );
    } else if (sourceTrigger.kind === 'interval') {
      setTriggerTab('recurring');
      setRecurringMode('interval');
      setIntervalMinutes(
        sourceTrigger.everyMs ? String(Math.max(1, Math.round(sourceTrigger.everyMs / 60_000))) : '60',
      );
    } else {
      setTriggerTab('recurring');
      setRecurringMode('cron');
      setCronExpression(sourceTrigger.expression ?? '30 8 * * *');
      setCronTimezone(sourceTrigger.timezone ?? '');
    }

    if (!sourceAction || sourceAction.kind === 'new_session') {
      setActionTab('new_session');
      setAgent(sourceAction?.kind === 'new_session' && sourceAction.agent ? sourceAction.agent : 'agy');
      setCwd(sourceAction?.kind === 'new_session' && sourceAction.cwd ? sourceAction.cwd : defaultCwd);
      setModel(sourceAction?.kind === 'new_session' ? sourceAction.model ?? '' : '');
      setEffort(sourceAction?.kind === 'new_session' ? sourceAction.effort ?? '' : '');
      setPermissionMode(
        sourceAction?.kind === 'new_session' && sourceAction.permissionMode
          ? sourceAction.permissionMode
          : 'auto',
      );
      setPrompt(sourceAction?.kind === 'new_session' ? sourceAction.prompt ?? '' : '');
      setFollowUpSessionId('');
      setShellCommand('');
      setShellTimeoutSec('300');
    } else if (sourceAction.kind === 'follow_up') {
      setActionTab('follow_up');
      setFollowUpSessionId(sourceAction.sessionId ?? '');
      setPrompt(sourceAction.prompt ?? '');
      setCwd(defaultCwd);
    } else {
      setActionTab('shell');
      setCwd(sourceAction.cwd ?? defaultCwd);
      setShellCommand(sourceAction.command ?? '');
      setShellTimeoutSec(
        sourceAction.timeoutMs ? String(Math.max(1, Math.round(sourceAction.timeoutMs / 1000))) : '300',
      );
    }
  }, [open, editingJob, initial, defaultCwd]);

  useEffect(() => {
    if (!open || actionTab !== 'new_session' || !onListModels || modelsByAgent[agent]) return;
    let cancelled = false;
    onListModels(agent)
      .then((res) => {
        if (!cancelled) setModelsByAgent((prev) => ({ ...prev, [agent]: res }));
      })
      .catch(() => {
        // Model suggestions are optional; user can still type a custom model.
      });
    return () => {
      cancelled = true;
    };
  }, [open, actionTab, agent, onListModels, modelsByAgent]);

  const modelOptions = modelsByAgent[agent]?.models ?? [];
  const availableEfforts =
    agent === 'opencode' || agent === 'copilot' || agent === 'native'
      ? []
      : effortsFor(modelOptions, model || undefined);

  const showPermissionWarning = permissionMode === 'auto' || (permissionMode as string) === 'ask';

  const buildTrigger = (): ScheduleTrigger | string => {
    if (triggerTab === 'quota_ready') {
      const pct = Number(minFiveHourPct);
      if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
        return 'Minimum 5h quota must be between 0 and 100%.';
      }
      return {
        kind: 'quota_ready',
        bucket,
        minFiveHourPct: pct,
        requireWeeklyAvailable,
        waitForReset,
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
    if (actionTab === 'new_session') {
      if (!cwd.trim()) return 'Choose or enter a project folder path.';
      if (!prompt.trim()) return 'Enter a prompt for the scheduled session.';
      return {
        kind: 'new_session',
        cwd: cwd.trim(),
        agent,
        prompt: prompt.trim(),
        permissionMode,
        ...(model.trim() ? { model: model.trim() } : {}),
        ...(effort && availableEfforts.includes(effort) ? { effort } : {}),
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
    const trigger = buildTrigger();
    if (typeof trigger === 'string') {
      setError(trigger);
      return;
    }
    const action = buildAction();
    if (typeof action === 'string') {
      setError(action);
      return;
    }

    setSubmitting(true);
    setError(null);
    try {
      const saved = editingJob
        ? await onUpdate(editingJob.id, { name: trimmedName, trigger, action, missedPolicy })
        : await onCreate({ name: trimmedName, trigger, action, missedPolicy });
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
      subtitle="Run an agent prompt or shell command automatically"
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

        <div role="tablist" aria-label="Trigger type" className="grid grid-cols-3 gap-1.5">
          {(
            [
              { id: 'quota_ready', label: 'Quota reset' },
              { id: 'at', label: 'One-shot' },
              { id: 'recurring', label: 'Recurring' },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={triggerTab === tab.id}
              onClick={() => setTriggerTab(tab.id)}
              className={chipClass(triggerTab === tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </div>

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
                className={INPUT_CLASS}
              />
            </div>

            <div className="flex items-center justify-between gap-3 py-1">
              <div className="min-w-0">
                <p className="text-xs font-medium text-zinc-200">Require weekly quota available</p>
                <p className="text-[11px] text-zinc-500">Wait if the 7-day limit is exhausted.</p>
              </div>
              <ToggleSwitch
                checked={requireWeeklyAvailable}
                label="Require weekly quota available"
                onClick={() => setRequireWeeklyAvailable((v) => !v)}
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
                checked={waitForReset}
                label="Wait for reset"
                onClick={() => setWaitForReset((v) => !v)}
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

        <div role="tablist" aria-label="Action type" className="grid grid-cols-3 gap-1.5">
          {(
            [
              { id: 'new_session', label: 'New session', icon: Play },
              { id: 'follow_up', label: 'Follow-up', icon: CalendarClock },
              { id: 'shell', label: 'Shell', icon: Terminal },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={actionTab === tab.id}
              onClick={() => setActionTab(tab.id)}
              className={chipClass(actionTab === tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </div>

        {actionTab === 'new_session' && (
          <div className="space-y-3 pt-1">
            <div className="space-y-1.5">
              <label htmlFor="schedule-cwd" className={LABEL_CLASS}>
                Project folder
              </label>
              {projects.length > 0 && (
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
              )}
              <input
                id="schedule-cwd"
                type="text"
                value={cwd}
                onChange={(e) => setCwd(e.target.value)}
                placeholder="/path/to/project"
                className={INPUT_CLASS}
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <label htmlFor="schedule-agent" className={LABEL_CLASS}>
                  Agent
                </label>
                <select
                  id="schedule-agent"
                  value={agent}
                  onChange={(e) => setAgent(e.target.value as AgentType)}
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
                  placeholder="Default"
                  className={INPUT_CLASS}
                />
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
                Prompt
              </label>
              <textarea
                id="schedule-prompt"
                rows={4}
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                placeholder="Check open pull requests and summarize failing checks..."
                className={`${INPUT_CLASS} resize-y min-h-[96px]`}
              />
            </div>
          </div>
        )}

        {actionTab === 'follow_up' && (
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
              {conversations.length > 0 && (
                <div className="max-h-36 overflow-y-auto rounded-xl bg-[#0a0a0b] border border-white/[0.06] divide-y divide-white/[0.04]">
                  {conversations.slice(0, 12).map((conv) => (
                    <button
                      key={`${conv.agent}-${conv.id}`}
                      type="button"
                      onClick={() => setFollowUpSessionId(conv.id)}
                      className={`w-full min-h-10 flex items-center justify-between gap-2 px-3 py-2 text-left text-xs transition-colors ${
                        followUpSessionId === conv.id
                          ? 'bg-accent/15 text-accent-soft'
                          : 'text-zinc-300 hover:bg-white/[0.04]'
                      }`}
                    >
                      <span className="truncate">{conv.title}</span>
                      <span className="text-[10px] text-zinc-500 shrink-0">
                        {agentMeta(conv.agent).label}
                      </span>
                    </button>
                  ))}
                </div>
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

        {actionTab === 'shell' && (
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
