import type {
  AgentType,
  EffortLevel,
  QuotaPacedBucketConfig,
  QuotaPacedTimeWindow,
  ScheduleAction,
  ScheduleIssueWorkerConfig,
  ScheduleJob,
  ScheduleTrigger,
} from '@tillr/shared';
import {
  agentForQuotaBucket,
  parseCommaList,
  parseDateTimeLocalToIso,
  parseIssueNumberList,
} from '../../schedules/scheduleFormat';
import {
  GH_REPO_RE,
  TIME_HHMM_RE,
  type ActionSnapshot,
  type PacedBucketDraft,
  type TriggerSnapshot,
} from './formModel';

/** A validation or save error; `field` is absent for errors that belong to no field. */
export interface FieldIssue {
  field?: string;
  message: string;
}

function issue(field: string, message: string): FieldIssue {
  return { field, message };
}

export function isFieldIssue(value: object): value is FieldIssue {
  return 'message' in value;
}

export function buildTrigger(
  values: TriggerSnapshot,
  { isOrch, editingJob }: { isOrch: boolean; editingJob?: ScheduleJob | null },
): ScheduleTrigger | FieldIssue {
  const {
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
  } = values;
  if (triggerTab === 'quota_paced') {
    const enabledDrafts = pacedBuckets.filter((b) => b.enabled);
    // Orch uses the worker configured in the repository, so it takes no buckets.
    if (!isOrch && enabledDrafts.length === 0) {
      return issue('buckets', 'Enable at least one quota bucket.');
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
        return issue(`prio:${draft.bucket}`, `Priority for ${draft.bucket} must be between 1 and 100.`);
      }
      const trimmedModel = draft.model.trim();
      if (trimmedModel && (trimmedModel.startsWith('-') || /\s/.test(trimmedModel))) {
        return issue(`model:${draft.bucket}`, `Model for ${draft.bucket} cannot start with "-" or contain spaces.`);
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
        return issue(`window:${w.id}:start`, `${label}: start time must be HH:MM (00:00–23:59).`);
      }
      if (!TIME_HHMM_RE.test(w.endTime.trim())) {
        return issue(`window:${w.id}:end`, `${label}: end time must be HH:MM (00:00–23:59).`);
      }
      const minPct = Number(w.minFiveHourPct);
      if (w.minFiveHourPct.trim() === '' || !Number.isFinite(minPct) || minPct < 0 || minPct > 100) {
        return issue(`window:${w.id}:pct`, `${label}: min 5h quota must be between 0 and 100%.`);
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
      return issue('minDuration', 'Min duration must be between 1 and 720 minutes.');
    }
    const maxDurMin = Number(pacedMaxDurationMin);
    if (pacedMaxDurationMin.trim() === '' || !Number.isFinite(maxDurMin) || maxDurMin < 1 || maxDurMin > 720) {
      return issue('maxDuration', 'Max duration must be between 1 and 720 minutes.');
    }
    if (minDurMin > maxDurMin) {
      return issue('minDuration', 'Min duration must not exceed max duration.');
    }
    const graceMin = Number(pacedGracePeriodMin);
    const graceMs = Math.round(graceMin * 60_000);
    if (pacedGracePeriodMin.trim() === '' || !Number.isFinite(graceMin) || graceMs < 10_000 || graceMs > 1_800_000) {
      return issue('grace', 'Grace period must be between 10 seconds and 30 minutes.');
    }
    const maxConc = Number(pacedMaxConcurrent);
    if (pacedMaxConcurrent.trim() === '' || !Number.isInteger(maxConc) || maxConc < 1 || maxConc > 10) {
      return issue('maxConcurrent', 'Max concurrent must be an integer between 1 and 10.');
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
        return issue('minPct', 'Minimum 5h quota must be between 0 and 100%.');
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
    if (!iso) return issue('runAt', 'Choose a valid date and time.');
    return { kind: 'at', runAt: iso };
  }
  if (recurringMode === 'interval') {
    const mins = Number(intervalMinutes);
    if (!Number.isFinite(mins) || mins < 1) {
      return issue('interval', 'Interval must be at least 1 minute.');
    }
    return { kind: 'interval', everyMs: Math.round(mins * 60_000) };
  }
  const expr = cronExpression.trim();
  if (!expr) return issue('cron', 'Enter a 5-field cron expression.');
  return {
    kind: 'cron',
    expression: expr,
    ...(cronTimezone.trim() ? { timezone: cronTimezone.trim() } : {}),
  };
}

export function buildAction(
  values: ActionSnapshot,
  {
    isQuotaPaced,
    pacedBuckets,
    availableEfforts,
  }: {
    isQuotaPaced: boolean;
    pacedBuckets: PacedBucketDraft[];
    availableEfforts: readonly EffortLevel[];
  },
): ScheduleAction | FieldIssue {
  const {
    actionTab,
    agent,
    cwd,
    model,
    effort,
    permissionMode,
    worktree,
    requireApprovalForExternalGithub,
    prompt,
    followUpSessionId,
    shellCommand,
    shellTimeoutSec,
    maxIssues,
    hiddenFields: hiddenActionFields,
    issueWorkerEnabled,
    iwRepo,
    iwOrder,
    iwSkipWithOpenPr,
    iwIncludeLabels,
    iwExcludeLabels,
    iwExcludeKeywords,
    iwExcludeNumbers,
    iwIssues,
    iwPrDependabot,
    iwPrOwn,
    iwPrOthers,
    iwPrAutoMerge,
    iwSaved: savedIssueWorker,
  } = values;
  if (actionTab === 'orch') {
    if (!cwd.trim()) return issue('cwd', 'Choose or enter a repository path.');
    return { kind: 'orch', cwd: cwd.trim(), maxIssues };
  }
  if (actionTab === 'new_session' || isQuotaPaced) {
    if (!cwd.trim()) return issue('cwd', 'Choose or enter a project folder path.');
    const useIssueWorker = isQuotaPaced && issueWorkerEnabled;
    if (!useIssueWorker && !prompt.trim()) {
      return issue('prompt', 'Enter a prompt for the scheduled session.');
    }

    // Keys this form does not edit (assignee, template, newer daemon options) are kept.
    const {
      enabled: _enabled,
      order: _order,
      skipWithOpenPr: _skipWithOpenPr,
      repo: _repo,
      includeLabels: _includeLabels,
      excludeLabels: _excludeLabels,
      excludeKeywords: _excludeKeywords,
      excludeNumbers: _excludeNumbers,
      issues: savedIssues,
      pullRequests: savedPrs,
      ...preserved
    } = savedIssueWorker ?? {};

    const buildIssueWorkerPayload = (enabled: boolean): ScheduleIssueWorkerConfig | FieldIssue => {
      const trimmedRepo = iwRepo.trim();
      if (enabled && trimmedRepo && !GH_REPO_RE.test(trimmedRepo)) {
        return issue('iwRepo', 'Repository must be in "owner/name" format.');
      }
      const mergeable = iwPrDependabot || iwPrOwn;
      const hasSource = iwIssues || mergeable || iwPrOthers;
      if (enabled && !hasSource) {
        return issue('sources', 'Pick at least one source: issues or pull requests.');
      }
      const includeLabels = parseCommaList(iwIncludeLabels);
      const excludeLabels = parseCommaList(iwExcludeLabels);
      const excludeKeywords = parseCommaList(iwExcludeKeywords);
      const excludeNumbers = parseIssueNumberList(iwExcludeNumbers);
      // An optional flag is sent if it was already set or differs from the daemon default.
      const flag = <K extends string>(key: K, was: boolean | undefined, value: boolean, fallback: boolean) =>
        (was !== undefined || value !== fallback ? { [key]: value } : {}) as { [P in K]?: boolean };
      const pullRequests = {
        ...savedPrs,
        ...flag('dependabot', savedPrs?.dependabot, iwPrDependabot, false),
        ...flag('own', savedPrs?.own, iwPrOwn, false),
        ...flag('others', savedPrs?.others, iwPrOthers, false),
        ...flag('autoMerge', savedPrs?.autoMerge, iwPrAutoMerge && mergeable, false),
      };
      return {
        ...preserved,
        enabled,
        order: iwOrder,
        skipWithOpenPr: iwSkipWithOpenPr,
        ...(trimmedRepo && GH_REPO_RE.test(trimmedRepo) ? { repo: trimmedRepo } : {}),
        ...(includeLabels.length > 0 ? { includeLabels } : {}),
        ...(excludeLabels.length > 0 ? { excludeLabels } : {}),
        ...(excludeKeywords.length > 0 ? { excludeKeywords } : {}),
        ...(excludeNumbers.length > 0 ? { excludeNumbers } : {}),
        // A disabled worker with no source would be rejected by the daemon.
        ...(hasSource ? flag('issues', savedIssues, iwIssues, true) : {}),
        ...(savedPrs || Object.keys(pullRequests).length > 0 ? { pullRequests } : {}),
      };
    };

    let issueWorker: ScheduleIssueWorkerConfig | undefined;
    if (useIssueWorker) {
      const built = buildIssueWorkerPayload(true);
      if (isFieldIssue(built)) return built;
      issueWorker = built;
    } else if (savedIssueWorker) {
      const built = buildIssueWorkerPayload(false);
      if (isFieldIssue(built)) return built;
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
      ...(requireApprovalForExternalGithub ? { requireApprovalForExternalGithub: true } : {}),
    };
  }
  if (actionTab === 'follow_up') {
    if (!followUpSessionId.trim()) return issue('sessionId', 'Select or enter a target session ID.');
    if (!prompt.trim()) return issue('prompt', 'Enter a follow-up prompt.');
    return {
      kind: 'follow_up',
      sessionId: followUpSessionId.trim(),
      prompt: prompt.trim(),
      ...(requireApprovalForExternalGithub ? { requireApprovalForExternalGithub: true } : {}),
    };
  }
  if (!cwd.trim()) return issue('cwd', 'Choose or enter a working directory.');
  if (!shellCommand.trim()) return issue('command', 'Enter a shell command to execute.');
  const timeoutSec = Number(shellTimeoutSec);
  if (shellTimeoutSec.trim() && (!Number.isFinite(timeoutSec) || timeoutSec < 1 || timeoutSec > 1800)) {
    return issue('timeout', 'Timeout must be between 1 and 1800 seconds.');
  }
  return {
    kind: 'shell',
    cwd: cwd.trim(),
    command: shellCommand.trim(),
    ...(shellTimeoutSec.trim() ? { timeoutMs: Math.round(timeoutSec * 1000) } : {}),
  };
}
