import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  AgentType,
  CreateScheduleRequest,
  ModelsResponse,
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
} from './formModel';
import { buildAction, buildTrigger, isFieldIssue, type FieldIssue, type FormPage } from './formRequest';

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
  onCreate,
  onUpdate,
  onSaved,
}: ScheduleFormOptions) {
  const defaultCwd = generalDir ?? projects[0]?.path ?? '';
  const defaultCwdRef = useRef(defaultCwd);
  defaultCwdRef.current = defaultCwd;

  const initialRef = useRef<{ trigger: TriggerSnapshot; action: ActionSnapshot } | null>(null);

  const [page, setPage] = useState<FormPage>('root');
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
  const loadedIdRef = useRef<string | null>(null);

  const patchTrigger = useCallback(
    (patch: Partial<TriggerSnapshot>) => setTrigger((prev) => ({ ...prev, ...patch })),
    [],
  );
  const patchAction = useCallback(
    (patch: Partial<ActionSnapshot>) => setAction((prev) => ({ ...prev, ...patch })),
    [],
  );

  useEffect(() => {
    if (!open) {
      loadedIdRef.current = null;
      return;
    }
    // Reloading the job already being edited keeps the user on the same page.
    const reload = Boolean(editingJob) && loadedIdRef.current === editingJob?.id;
    loadedIdRef.current = editingJob?.id ?? null;
    if (!reload) setPage('root');
    setError(null);
    setSubmitting(false);

    const snapshots = initialSnapshots(editingJob, initial, defaultCwdRef.current);
    initialRef.current = editingJob ? snapshots : null;

    const loadedName = editingJob?.name ?? initial?.name ?? '';
    const loadedPolicy = editingJob?.missedPolicy ?? initial?.missedPolicy ?? 'skip';
    setBaseline({ name: loadedName, missedPolicy: loadedPolicy, ...snapshots });
    setName(loadedName);
    setMissedPolicy(loadedPolicy);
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

  const selectTriggerTab = (tab: TriggerTab) => {
    patchTrigger({ triggerTab: tab });
    if (tab !== 'quota_paced') return;
    setAction((prev) => ({
      ...prev,
      actionTab: prev.actionTab === 'orch' ? prev.actionTab : 'new_session',
      worktree: !editingJob && prev.worktree === undefined ? true : prev.worktree,
    }));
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

  const fail = (issue: FieldIssue) => {
    setPage(issue.page);
    setError(issue);
  };

  const errorFor = (field: string): string | undefined =>
    error?.field === field ? error.message : undefined;

  const submit = async () => {
    const trimmedName = name.trim();
    if (!trimmedName) {
      fail({ page: 'root', field: 'name', message: 'Schedule name is required.' });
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
        editingJob,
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
      fail({ page: 'root', message: (err as Error).message || 'Failed to save schedule.' });
    } finally {
      setSubmitting(false);
    }
  };

  return {
    page,
    setPage,
    name,
    setName,
    trigger,
    patchTrigger,
    selectTriggerTab,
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
