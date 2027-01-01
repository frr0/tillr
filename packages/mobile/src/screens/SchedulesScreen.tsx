import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AgentType,
  CreateScheduleRequest,
  HeldIssue,
  ModelsResponse,
  ProjectInfo,
  ReleaseHeldIssueResponse,
  ScheduleGithubReposResponse,
  DecideExternalApprovalRequest,
  ScheduleJob,
  ScheduleRun,
  UpdateScheduleRequest,
} from '@tillr/shared';
import { CalendarClock, Plus, RefreshCw } from 'lucide-react';
import { TillrWordmark } from '../components/TillrLogo';
import { ScheduleDetailPage } from '../components/ScheduleDetailPage';
import { ScheduleFormSheet } from '../components/ScheduleFormSheet';
import { ActionsMenu } from '../components/schedules/ActionsMenu';
import { FeedbackBanner } from '../components/schedules/FeedbackBanner';
import { dismissTopLayer } from '../components/schedules/layers';
import { PRIMARY_BUTTON } from '../components/browseShared';
import { CARD_RADIUS, CONTROL, tabClass } from '../components/shapes';
import {
  canTogglePauseSchedule,
  describeActionFailure,
  formatActionSummary,
  formatCardTrigger,
  humanizeLastError,
  isActiveScheduleStatus,
  isHistoryScheduleStatus,
  isIssueWorkerActionEnabled,
  scheduleStatusDotClass,
  scheduleStatusLabel,
  type ActionFeedback,
} from '../schedules/scheduleFormat';

type FilterTab = 'active' | 'paused' | 'history' | 'all';

export interface SchedulesScreenProps {
  jobs: ScheduleJob[];
  runsByJob: Record<string, ScheduleRun[]>;
  runUpdatedSeq?: number;
  loading: boolean;
  error?: string | null;
  projects: ProjectInfo[];
  generalDir?: string;
  activeSessionId?: string | null;
  activeSessionTitle?: string;
  initialSelectedJobId?: string | null;
  onInitialSelectedConsumed?: () => void;
  onBackHandlerChange?: (handler: (() => boolean) | null) => void;
  onOpenDrawer: () => void;
  onRefresh: () => Promise<void> | void;
  onListModels?: (agent: AgentType) => Promise<ModelsResponse>;
  onListGithubRepos?: (cwd: string) => Promise<ScheduleGithubReposResponse>;
  onCreate: (req: CreateScheduleRequest) => Promise<ScheduleJob>;
  onUpdate: (id: string, req: UpdateScheduleRequest) => Promise<ScheduleJob>;
  onDelete: (id: string) => Promise<void>;
  onPause: (id: string) => Promise<ScheduleJob>;
  onResume: (id: string) => Promise<ScheduleJob>;
  onRunNow: (id: string) => Promise<ScheduleRun>;
  onLoadRuns: (id: string) => Promise<ScheduleRun[]>;
  onLoadHeldIssues?: (id: string) => Promise<HeldIssue[]>;
  onReleaseHeldIssue?: (
    jobId: string,
    issueNumber: number,
    confirmUnpublished?: boolean,
  ) => Promise<ReleaseHeldIssueResponse>;
  onDecideExternalApproval?: (
    id: string,
    body: DecideExternalApprovalRequest,
  ) => Promise<ScheduleJob>;
  onOpenSession: (sessionId: string, job: ScheduleJob) => void;
}

export function SchedulesScreen({
  jobs,
  runsByJob,
  runUpdatedSeq = 0,
  loading,
  error,
  projects,
  generalDir,
  activeSessionId,
  activeSessionTitle,
  initialSelectedJobId,
  onInitialSelectedConsumed,
  onBackHandlerChange,
  onOpenDrawer,
  onRefresh,
  onListModels,
  onListGithubRepos,
  onCreate,
  onUpdate,
  onDelete,
  onPause,
  onResume,
  onRunNow,
  onLoadRuns,
  onLoadHeldIssues,
  onReleaseHeldIssue,
  onDecideExternalApproval,
  onOpenSession,
}: SchedulesScreenProps) {
  const [filter, setFilter] = useState<FilterTab>('active');
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  // A schedule asked for while another one is open: the detail page decides when to switch.
  const [pendingJobId, setPendingJobId] = useState<string | null>(null);
  // The schedule whose page is on screen: a selected id may be missing from the list.
  const openJobIdRef = useRef<string | null>(null);
  openJobIdRef.current = jobs.some((j) => j.id === selectedJobId) ? selectedJobId : null;
  const seenJobIdRef = useRef<string | null>(null);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [loadingRunsId, setLoadingRunsId] = useState<string | null>(null);
  const [heldIssuesByJob, setHeldIssuesByJob] = useState<Record<string, HeldIssue[]>>({});
  const [heldErrorByJob, setHeldErrorByJob] = useState<Record<string, string>>({});
  const heldReqSeqRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!initialSelectedJobId) return;
    const current = openJobIdRef.current;
    if (current && current !== initialSelectedJobId) {
      setPendingJobId(initialSelectedJobId);
    } else {
      setSelectedJobId(initialSelectedJobId);
      setPendingJobId(null);
    }
    onInitialSelectedConsumed?.();
  }, [initialSelectedJobId, onInitialSelectedConsumed]);

  const handleLoadRuns = useCallback(
    async (id: string) => {
      setLoadingRunsId(id);
      try {
        return await onLoadRuns(id);
      } finally {
        setLoadingRunsId((prev) => (prev === id ? null : prev));
      }
    },
    [onLoadRuns],
  );

  const counts = useMemo(
    () => ({
      active: jobs.filter((j) => isActiveScheduleStatus(j.status)).length,
      paused: jobs.filter((j) => j.status === 'paused').length,
      history: jobs.filter((j) => isHistoryScheduleStatus(j.status)).length,
      all: jobs.length,
    }),
    [jobs],
  );

  const visibleJobs = useMemo(() => {
    switch (filter) {
      case 'active':
        return jobs.filter((j) => isActiveScheduleStatus(j.status));
      case 'paused':
        return jobs.filter((j) => j.status === 'paused');
      case 'history':
        return jobs.filter((j) => isHistoryScheduleStatus(j.status));
      case 'all':
        return jobs;
    }
  }, [jobs, filter]);

  const selectedJob = useMemo(
    () => jobs.find((j) => j.id === selectedJobId) ?? null,
    [jobs, selectedJobId],
  );
  const selectedIsIssueWorker = selectedJob ? isIssueWorkerActionEnabled(selectedJob.action) : false;

  // Forget a schedule deleted while open (but not one preselected before the list arrived).
  useEffect(() => {
    if (selectedJob) {
      seenJobIdRef.current = selectedJob.id;
    } else if (selectedJobId && seenJobIdRef.current === selectedJobId) {
      setSelectedJobId(pendingJobId);
      setPendingJobId(null);
    }
  }, [selectedJob, selectedJobId, pendingJobId]);

  const loadHeldIssues = useCallback(
    async (jobId: string) => {
      if (!onLoadHeldIssues) return;
      const seq = ++heldReqSeqRef.current;
      try {
        const items = await onLoadHeldIssues(jobId);
        if (!mountedRef.current || seq !== heldReqSeqRef.current) return;
        setHeldIssuesByJob((prev) => ({ ...prev, [jobId]: items }));
        setHeldErrorByJob((prev) => {
          if (!(jobId in prev)) return prev;
          const next = { ...prev };
          delete next[jobId];
          return next;
        });
      } catch (err) {
        if (!mountedRef.current || seq !== heldReqSeqRef.current) return;
        const message = (err as Error)?.message?.trim() || 'Failed to load held issues.';
        setHeldErrorByJob((prev) => ({ ...prev, [jobId]: message }));
      }
    },
    [onLoadHeldIssues],
  );

  // Fetch held issues when opening detail for an issue-worker job or when a run_updated arrives.
  useEffect(() => {
    if (!selectedJob || !selectedIsIssueWorker || !onLoadHeldIssues) return;
    void loadHeldIssues(selectedJob.id);
  }, [selectedJob?.id, selectedIsIssueWorker, runUpdatedSeq, onLoadHeldIssues, loadHeldIssues]);

  const handleRefresh = useCallback(async () => {
    await onRefresh();
    if (selectedJob && selectedIsIssueWorker && onLoadHeldIssues) {
      void loadHeldIssues(selectedJob.id);
    }
  }, [onRefresh, selectedJob, selectedIsIssueWorker, onLoadHeldIssues, loadHeldIssues]);

  const handleReleaseHeldIssue = useCallback(
    async (
      jobId: string,
      issueNumber: number,
      confirmUnpublished?: boolean,
    ): Promise<ReleaseHeldIssueResponse> => {
      if (!onReleaseHeldIssue) {
        throw new Error('Release action is unavailable.');
      }
      const res = await onReleaseHeldIssue(jobId, issueNumber, confirmUnpublished);
      heldReqSeqRef.current += 1;
      if (mountedRef.current) {
        setHeldIssuesByJob((prev) => ({ ...prev, [jobId]: res.heldIssues }));
        setHeldErrorByJob((prev) => {
          if (!(jobId in prev)) return prev;
          const next = { ...prev };
          delete next[jobId];
          return next;
        });
      }
      return res;
    },
    [onReleaseHeldIssue],
  );

  // Menus, form pages and the detail page each register their own layer.
  useEffect(() => {
    if (!onBackHandlerChange) return;
    onBackHandlerChange(dismissTopLayer);
    return () => onBackHandlerChange(null);
  }, [onBackHandlerChange]);

  const openCreate = () => setShowForm(true);

  const quickAction = async (jobId: string, fn: () => Promise<unknown>, fallback: string) => {
    setBusyId(jobId);
    setFeedback(null);
    try {
      await fn();
    } catch (err) {
      setFeedback(describeActionFailure(err, fallback));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="h-full flex flex-col bg-base safe-top">
      <header className="relative z-20 flex items-center justify-between gap-2 px-3.5 pt-3 pb-2.5 border-b border-default bg-surface/90 backdrop-blur-md">
        <div className="flex items-center gap-2.5 min-w-0">
          <button
            type="button"
            onClick={onOpenDrawer}
            aria-label="Open chats"
            className={`shrink-0 inline-flex items-center justify-center ${CONTROL} active:scale-95 transition-transform`}
          >
            <TillrWordmark className="text-muted text-[1.75rem]" />
          </button>
          <span className="text-dim">/</span>
          <h1 className="text-sm font-semibold text-primary truncate">Schedules</h1>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() => void handleRefresh()}
            aria-label="Refresh schedules"
            className={`flex items-center justify-center ${CONTROL} text-muted hover:text-primary hover:bg-elevated active:scale-95 transition-all`}
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin text-body' : ''}`} />
          </button>
          <button
            type="button"
            onClick={openCreate}
            aria-label="New schedule"
            className={`${PRIMARY_BUTTON} gap-1.5`}
          >
            <Plus className="w-4 h-4" />
            <span>New</span>
          </button>
        </div>
      </header>

      <div className="px-3.5 pt-3 pb-2 border-b border-default">
        <div role="tablist" aria-label="Schedule filter" className="flex items-center gap-1.5 overflow-x-auto">
          {(
            [
              { id: 'active', label: 'Active' },
              { id: 'paused', label: 'Paused' },
              { id: 'history', label: 'History' },
              { id: 'all', label: 'All' },
            ] as const
          ).map((tab) => {
            const active = filter === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setFilter(tab.id)}
                className={`${tabClass(active)} inline-flex items-center justify-center gap-1.5`}
              >
                <span>{tab.label}</span>
                <span className="text-[11px] tabular-nums text-muted">{counts[tab.id]}</span>
              </button>
            );
          })}
        </div>
      </div>

      <main className="flex-1 overflow-y-auto px-3.5 py-3 safe-bottom">
        {feedback && (
          <FeedbackBanner feedback={feedback} onDismiss={() => setFeedback(null)} className="mb-3" />
        )}
        {error && !feedback && (
          <div
            role="alert"
            className="mb-3 rounded-box bg-surface border border-default px-3 py-2 text-xs text-body dot before:bg-danger"
          >
            {error}
          </div>
        )}

        {visibleJobs.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-16 px-4 text-center space-y-3">
            <div className="w-12 h-12 rounded-full bg-elevated border border-default flex items-center justify-center text-muted">
              <CalendarClock className="w-6 h-6" />
            </div>
            <div className="space-y-1">
              <p className="text-sm font-medium text-body">
                No {filter === 'all' ? '' : `${filter} `}schedules
              </p>
              <p className="text-xs text-dim max-w-xs">
                Queue prompts for quota resets, one-shot times, intervals, cron expressions, or shell commands.
              </p>
            </div>
            <button
              type="button"
              onClick={openCreate}
              className={`${PRIMARY_BUTTON} gap-1.5`}
            >
              <Plus className="w-4 h-4" />
              Create schedule
            </button>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2.5">
            {visibleJobs.map((job) => {
              const isPaused = job.status === 'paused';

              return (
                <article
                  key={job.id}
                  className={`${CARD_RADIUS} flex items-start bg-surface border border-default hover:border-strong transition-colors`}
                >
                  <button
                    type="button"
                    onClick={() => setSelectedJobId(job.id)}
                    className="min-w-0 flex-1 self-stretch text-left p-3.5 pr-1 space-y-1.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <span
                          className={`w-2 h-2 rounded-full shrink-0 ${scheduleStatusDotClass(job.status)}`}
                        />
                        <h2 className="text-sm font-semibold text-primary truncate">{job.name}</h2>
                      </div>
                      <span
                        className={`shrink-0 text-[11px] text-muted`}
                      >
                        {scheduleStatusLabel(job.status)}
                      </span>
                    </div>

                    <p className="text-xs text-body line-clamp-2 break-words">{formatCardTrigger(job)}</p>
                    <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                      <p className="text-[11px] text-dim truncate">{formatActionSummary(job.action)}</p>
                      {isIssueWorkerActionEnabled(job.action) && (
                        <span className="shrink-0 inline-flex items-center rounded-full border border-default bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-muted">
                          Issue worker
                        </span>
                      )}
                    </div>

                    {job.pendingExternalApproval &&
                      !(job.trigger.kind === 'quota_paced' && job.quotaStatus?.reason) && (
                        <p className="text-[11px] text-body dot before:bg-warning">
                          Waiting for your approval
                        </p>
                      )}
                    {job.lastError && (
                      <p className="text-[11px] text-danger truncate">Error: {humanizeLastError(job.lastError)}</p>
                    )}
                  </button>

                  <div className="p-1">
                    <ActionsMenu
                      name={job.name}
                      disabled={busyId === job.id}
                      paused={isPaused}
                      onRunNow={() =>
                        void quickAction(job.id, () => onRunNow(job.id), 'Failed to trigger schedule.')
                      }
                      onTogglePause={
                        canTogglePauseSchedule(job.status)
                          ? () =>
                              void quickAction(
                                job.id,
                                () => (isPaused ? onResume(job.id) : onPause(job.id)),
                                isPaused ? 'Failed to resume schedule.' : 'Failed to pause schedule.',
                              )
                          : undefined
                      }
                      onDelete={() =>
                        void quickAction(job.id, () => onDelete(job.id), 'Failed to delete schedule.')
                      }
                    />
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </main>

      {selectedJob && (
        <ScheduleDetailPage
          key={selectedJob.id}
          job={selectedJob}
          runs={runsByJob[selectedJob.id] ?? []}
          loadingRuns={loadingRunsId === selectedJob.id}
          heldIssues={heldIssuesByJob[selectedJob.id] ?? []}
          heldError={heldErrorByJob[selectedJob.id] ?? null}
          projects={projects}
          generalDir={generalDir}
          activeSessionId={activeSessionId}
          activeSessionTitle={activeSessionTitle}
          onListModels={onListModels}
          onListGithubRepos={onListGithubRepos}
          onUpdate={onUpdate}
          switchRequested={pendingJobId !== null}
          onSwitch={() => {
            setSelectedJobId(pendingJobId);
            setPendingJobId(null);
          }}
          onCancelSwitch={() => setPendingJobId(null)}
          onClose={() => {
            setSelectedJobId(null);
            setPendingJobId(null);
          }}
          onLoadRuns={handleLoadRuns}
          onReleaseHeldIssue={onReleaseHeldIssue ? handleReleaseHeldIssue : undefined}
          onDecideExternalApproval={onDecideExternalApproval}
          onPause={onPause}
          onResume={onResume}
          onRunNow={onRunNow}
          onDelete={onDelete}
          onOpenSession={(sessionId, job) => {
            setSelectedJobId(null);
            setPendingJobId(null);
            onOpenSession(sessionId, job);
          }}
        />
      )}

      <ScheduleFormSheet
        open={showForm}
        projects={projects}
        generalDir={generalDir}
        activeSessionId={activeSessionId}
        activeSessionTitle={activeSessionTitle}
        onListModels={onListModels}
        onListGithubRepos={onListGithubRepos}
        onClose={() => setShowForm(false)}
        onCreate={onCreate}
        onUpdate={onUpdate}
      />
    </div>
  );
}
