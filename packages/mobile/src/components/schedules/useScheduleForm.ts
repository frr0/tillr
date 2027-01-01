import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AgentType,
  CreateScheduleRequest,
  ModelsResponse,
  ScheduleGithubReposResponse,
  ProjectInfo,
  QuotaBucketId,
  ScheduleAction,
  ScheduleJob,
  ScheduleMissedPolicy,
  ScheduleTrigger,
  UpdateScheduleRequest,
} from '@tillr/shared';
import { visibleModels } from '@tillr/shared';
import { effortsFor } from '../../effort';
import {
  actionSnapshotsEqual,
  createWindowDraftId,
  initialSnapshots,
  triggerSnapshotsEqual,
  type ActionSnapshot,
  type PacedBucketDraft,
  type PacedWindowDraft,
  type ScheduleFormInitial,
  type TriggerSnapshot,
  type TriggerTab,
  type WorkChoice,
} from './formModel';
import { buildAction, buildTrigger, isFieldIssue, type FieldIssue } from './formRequest';
import { routeError } from './routeError';
import { useRepoLookup } from './useRepoLookup';

export interface ScheduleFormOptions {
  open: boolean;
  onClose: () => void;
  editingJob?: ScheduleJob | null;
  initial?: ScheduleFormInitial | null;
  projects: ProjectInfo[];
  generalDir?: string;
  activeSessionId?: string | null;
  activeSessionTitle?: string;
  onListModels?: (agent: AgentType) => Promise<ModelsResponse>;
  onListGithubRepos?: (cwd: string) => Promise<ScheduleGithubReposResponse>;
  onCreate: (req: CreateScheduleRequest) => Promise<ScheduleJob>;
  onUpdate: (id: string, req: UpdateScheduleRequest) => Promise<ScheduleJob>;
  onSaved?: (job: ScheduleJob) => void;
}

export function useScheduleForm({
  open,
  onClose,
  editingJob,
  initial,
  projects,
  generalDir,
  onListModels,
  onListGithubRepos,
  onCreate,
  onUpdate,
  onSaved,
}: ScheduleFormOptions) {
  const defaultCwd = generalDir ?? projects[0]?.path ?? '';
  const defaultCwdRef = useRef(defaultCwd);
  defaultCwdRef.current = defaultCwd;

  const initialRef = useRef<{ trigger: TriggerSnapshot; action: ActionSnapshot } | null>(null);

  // The trigger to return to when the work chosen cannot be quota paced.
  const unpacedRef = useRef<TriggerTab>('quota_ready');
  const [name, setName] = useState('');
  const [trigger, setTrigger] = useState(() => initialSnapshots(null, null, defaultCwd).trigger);
  const [action, setAction] = useState(() => initialSnapshots(null, null, defaultCwd).action);
  const [missedPolicy, setMissedPolicy] = useState<ScheduleMissedPolicy>('skip');
  const [modelsByAgent, setModelsByAgent] = useState<Record<string, ModelsResponse>>({});
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<FieldIssue | null>(null);
  // Values as loaded, to tell whether the user changed anything.
  const [baseline, setBaseline] = useState<{
    name: string;
    missedPolicy: ScheduleMissedPolicy;
    trigger: TriggerSnapshot;
    action: ActionSnapshot;
  } | null>(null);

  const patchTrigger = useCallback(
    (patch: Partial<TriggerSnapshot>) => setTrigger((prev) => ({ ...prev, ...patch })),
    [],
  );
  const patchAction = useCallback(
    (patch: Partial<ActionSnapshot>) => setAction((prev) => ({ ...prev, ...patch })),
    [],
  );

  useEffect(() => {
    if (!open) return;
    setError(null);
    setSubmitting(false);

    const snapshots = initialSnapshots(editingJob, initial, defaultCwdRef.current);
    initialRef.current = editingJob ? snapshots : null;

    const loadedName = editingJob?.name ?? initial?.name ?? '';
    const loadedPolicy = editingJob?.missedPolicy ?? initial?.missedPolicy ?? 'skip';
    setBaseline({ name: loadedName, missedPolicy: loadedPolicy, ...snapshots });
    setName(loadedName);
    setMissedPolicy(loadedPolicy);
    unpacedRef.current =
      snapshots.trigger.triggerTab === 'quota_paced' ? 'quota_ready' : snapshots.trigger.triggerTab;
    setTrigger(snapshots.trigger);
    setAction(snapshots.action);
  }, [open, editingJob, initial]);

  const { triggerTab } = trigger;
  const { actionTab, agent, model } = action;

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
  const isSession = !isOrch && (actionTab === 'new_session' || isQuotaPaced);

  const enterPaced = () =>
    setAction((prev) => ({
      ...prev,
      worktree: !editingJob && prev.worktree === undefined ? true : prev.worktree,
    }));

  const selectTriggerTab = (tab: TriggerTab) => {
    if (tab === trigger.triggerTab) return;
    patchTrigger({ triggerTab: tab });
    if (tab !== 'quota_paced') {
      unpacedRef.current = tab;
      return;
    }
    // Only the work choice turns the issue worker on.
    patchAction({ issueWorkerEnabled: false });
    enterPaced();
  };

  const work: WorkChoice =
    actionTab !== 'new_session'
      ? actionTab
      : isQuotaPaced && action.issueWorkerEnabled
        ? 'issues'
        : 'prompt';

  /** Switches the kind of work without dropping anything typed for the others. */
  const setWork = (next: WorkChoice) => {
    if (next === work) return;
    const nextTab = next === 'issues' || next === 'prompt' ? 'new_session' : next;
    patchAction({ actionTab: nextTab, issueWorkerEnabled: next === 'issues' });
    if (next === 'issues') {
      patchTrigger({ triggerTab: 'quota_paced' });
      enterPaced();
    } else if (isQuotaPaced && (next === 'follow_up' || next === 'shell')) {
      patchTrigger({ triggerTab: unpacedRef.current });
    }
  };

  const updatePacedBucket = (bucketId: QuotaBucketId, patch: Partial<PacedBucketDraft>) => {
    setTrigger((prev) => ({
      ...prev,
      pacedBuckets: prev.pacedBuckets.map((entry) =>
        entry.bucket === bucketId ? { ...entry, ...patch } : entry,
      ),
    }));
  };

  const updatePacedWindow = (windowId: string, patch: Partial<PacedWindowDraft>) => {
    setTrigger((prev) => ({
      ...prev,
      pacedWindows: prev.pacedWindows.map((w) => (w.id === windowId ? { ...w, ...patch } : w)),
    }));
  };

  const removePacedWindow = (windowId: string) => {
    setTrigger((prev) => ({ ...prev, pacedWindows: prev.pacedWindows.filter((w) => w.id !== windowId) }));
  };

  const addPacedWindow = (): string => {
    const id = createWindowDraftId();
    setTrigger((prev) => ({
      ...prev,
      pacedWindows: [
        ...prev.pacedWindows,
        {
          id,
          name: 'Window',
          startTime: '09:00',
          endTime: '17:00',
          minFiveHourPct: '20',
          allowRun: true,
          allowExpiringSurplus: true,
        },
      ],
    }));
    return id;
  };

  const dirty =
    open &&
    baseline !== null &&
    (name !== baseline.name ||
      missedPolicy !== baseline.missedPolicy ||
      !triggerSnapshotsEqual(trigger, baseline.trigger) ||
      !actionSnapshotsEqual(action, baseline.action));

  const { lookup, retry: retryRepos } = useRepoLookup(
    action.cwd,
    open && work === 'issues' ? onListGithubRepos : undefined,
  );
  const savedRepo = action.iwRepo.trim();
  const repoMismatch =
    work === 'issues' &&
    savedRepo !== '' &&
    lookup.status === 'known' &&
    lookup.repos.length > 0 &&
    !lookup.repos.some((r) => r.toLowerCase() === savedRepo.toLowerCase())
      ? `Repository ${savedRepo} is not a GitHub remote of this folder (${lookup.repos.join(', ')}).`
      : null;

  // A new object each time, so that the same error submitted twice is shown again.
  const fail = (issue: FieldIssue) => setError({ ...issue });

  const errorFor = (field: string): string | undefined =>
    error?.field === field ? error.message : undefined;

  const submit = async () => {
    if (repoMismatch) return;
    const trimmedName = name.trim();
    if (!trimmedName) {
      fail({ field: 'name', message: 'Schedule name is required.' });
      return;
    }

    // The issue worker only counts while the trigger is quota paced.
    const currentAction: ActionSnapshot = {
      ...action,
      issueWorkerEnabled: isQuotaPaced && action.issueWorkerEnabled,
    };
    const triggerChanged =
      !editingJob ||
      !initialRef.current ||
      !triggerSnapshotsEqual(trigger, initialRef.current.trigger) ||
      // Paced buckets depend on the action: switching to or from orch rewrites the trigger.
      (isQuotaPaced && isOrch !== (editingJob.action.kind === 'orch'));
    const actionChanged =
      !editingJob || !initialRef.current || !actionSnapshotsEqual(currentAction, initialRef.current.action);

    let builtTrigger: ScheduleTrigger | undefined;
    if (triggerChanged) {
      const built = buildTrigger(trigger, { isOrch, editingJob });
      if (isFieldIssue(built)) {
        fail(built);
        return;
      }
      builtTrigger = built;
    }

    let builtAction: ScheduleAction | undefined;
    if (actionChanged) {
      const built = buildAction(currentAction, {
        isQuotaPaced,
        pacedBuckets: trigger.pacedBuckets,
        availableEfforts,
      });
      if (isFieldIssue(built)) {
        fail(built);
        return;
      }
      builtAction = built;
    }

    setSubmitting(true);
    setError(null);
    try {
      let saved: ScheduleJob;
      if (editingJob) {
        const patch: UpdateScheduleRequest = {};
        if (trimmedName !== editingJob.name) patch.name = trimmedName;
        if (builtTrigger) patch.trigger = builtTrigger;
        if (builtAction) patch.action = builtAction;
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
          trigger: builtTrigger!,
          action: builtAction!,
          missedPolicy,
        });
      }
      onSaved?.(saved);
      onClose();
    } catch (err) {
      const message = (err as Error).message || 'Failed to save schedule.';
      fail({
        field: routeError(message, {
          work,
          triggerTab,
          recurringMode: trigger.recurringMode,
          windows: trigger.pacedWindows,
          sent: builtTrigger,
        }),
        message,
      });
    } finally {
      setSubmitting(false);
    }
  };

  return {
    name,
    setName,
    trigger,
    patchTrigger,
    selectTriggerTab,
    work,
    setWork,
    lookup,
    retryRepos,
    repoMismatch,
    updatePacedBucket,
    updatePacedWindow,
    removePacedWindow,
    addPacedWindow,
    action,
    patchAction,
    setAction,
    missedPolicy,
    setMissedPolicy,
    modelsByAgent,
    modelOptions,
    availableEfforts,
    isQuotaPaced,
    isOrch,
    isSession,
    submitting,
    dirty,
    error,
    errorFor,
    submit,
  };
}

export type ScheduleForm = ReturnType<typeof useScheduleForm>;
