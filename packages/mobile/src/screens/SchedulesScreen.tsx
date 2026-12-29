import { useCallback, useEffect, useMemo, useState } from 'react';
import type {
  AgentType,
  CreateScheduleRequest,
  ModelsResponse,
  ProjectInfo,
  ScheduleJob,
  ScheduleRun,
  UpdateScheduleRequest,
} from '@tillr/shared';
import { CalendarClock, Plus, RefreshCw } from 'lucide-react';
import { TillrWordmark } from '../components/TillrLogo';
import { ScheduleDetailSheet } from '../components/ScheduleDetailSheet';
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
  scheduleStatusBadgeClass,
  scheduleStatusDotClass,
  scheduleStatusLabel,
  type ActionFeedback,
} from '../schedules/scheduleFormat';

type FilterTab = 'active' | 'paused' | 'history' | 'all';

export interface SchedulesScreenProps {
  jobs: ScheduleJob[];
  runsByJob: Record<string, ScheduleRun[]>;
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
  onCreate: (req: CreateScheduleRequest) => Promise<ScheduleJob>;
  onUpdate: (id: string, req: UpdateScheduleRequest) => Promise<ScheduleJob>;
  onDelete: (id: string) => Promise<void>;
  onPause: (id: string) => Promise<ScheduleJob>;
  onResume: (id: string) => Promise<ScheduleJob>;
  onRunNow: (id: string) => Promise<ScheduleRun>;
  onLoadRuns: (id: string) => Promise<ScheduleRun[]>;
  onOpenSession: (sessionId: string, job: ScheduleJob) => void;
}

export function SchedulesScreen({
  jobs,
  runsByJob,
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
  onCreate,
  onUpdate,
  onDelete,
  onPause,
  onResume,
  onRunNow,
  onLoadRuns,
  onOpenSession,
}: SchedulesScreenProps) {
  const [filter, setFilter] = useState<FilterTab>('active');
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [editingJob, setEditingJob] = useState<ScheduleJob | null>(null);
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [loadingRunsId, setLoadingRunsId] = useState<string | null>(null);

  useEffect(() => {
    if (!initialSelectedJobId) return;
    setSelectedJobId(initialSelectedJobId);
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

  // Menus, form pages and the detail page each register their own layer.
  useEffect(() => {
    if (!onBackHandlerChange) return;
    onBackHandlerChange(dismissTopLayer);
    return () => onBackHandlerChange(null);
  }, [onBackHandlerChange]);

  const openCreate = () => {
    setEditingJob(null);
    setShowForm(true);
  };

  const openEdit = (job: ScheduleJob) => {
    setSelectedJobId(null);
    setEditingJob(job);
    setShowForm(true);
  };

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
    <div className="h-full flex flex-col bg-surface-base safe-top">
      <header className="relative z-20 flex items-center justify-between gap-2 px-3.5 pt-3 pb-2.5 border-b border-white/[0.06] bg-[#111113]/90 backdrop-blur-md">
        <div className="flex items-center gap-2.5 min-w-0">
          <button
            type="button"
            onClick={onOpenDrawer}
            aria-label="Open chats"
            className={`shrink-0 inline-flex items-center justify-center ${CONTROL} active:scale-95 transition-transform`}
          >
            <TillrWordmark className="text-zinc-400 text-[1.75rem]" />
          </button>
          <span className="text-zinc-700">/</span>
          <h1 className="text-sm font-semibold text-zinc-100 truncate">Schedules</h1>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          <button
            type="button"
            onClick={() => void onRefresh()}
            aria-label="Refresh schedules"
            className={`flex items-center justify-center ${CONTROL} text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06] active:scale-95 transition-all`}
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin text-zinc-300' : ''}`} />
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

      <div className="px-3.5 pt-3 pb-2 border-b border-white/[0.05]">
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
                <span className="text-[11px] tabular-nums text-zinc-500">{counts[tab.id]}</span>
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
            className="mb-3 rounded-xl bg-red-500/15 border border-red-500/30 px-3 py-2 text-xs text-red-200"
          >
            {error}
          </div>
        )}

        {visibleJobs.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-16 px-4 text-center space-y-3">
            <div className="w-12 h-12 rounded-2xl bg-white/[0.05] border border-white/[0.08] flex items-center justify-center text-zinc-400">
              <CalendarClock className="w-6 h-6" />
            </div>
            <div className="space-y-1">
              <p className="text-sm font-medium text-zinc-200">
                No {filter === 'all' ? '' : `${filter} `}schedules
              </p>
              <p className="text-xs text-zinc-500 max-w-xs">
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
                  className={`${CARD_RADIUS} flex items-start bg-surface-card border border-white/[0.06] hover:border-white/[0.15] transition-colors`}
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
                        <h2 className="text-sm font-semibold text-zinc-100 truncate">{job.name}</h2>
                      </div>
                      <span
                        className={`shrink-0 inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-medium ${scheduleStatusBadgeClass(job.status)}`}
                      >
                        {scheduleStatusLabel(job.status)}
                      </span>
                    </div>

                    <p className="text-xs text-zinc-300 line-clamp-2 break-words">{formatCardTrigger(job)}</p>
                    <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                      <p className="text-[11px] text-zinc-500 truncate">{formatActionSummary(job.action)}</p>
                      {isIssueWorkerActionEnabled(job.action) && (
                        <span className="shrink-0 inline-flex items-center rounded-full border border-indigo-500/30 bg-indigo-500/15 px-1.5 py-0.5 text-[10px] font-medium text-indigo-300">
                          Issue worker
                        </span>
                      )}
                    </div>

                    {job.lastError && (
                      <p className="text-[11px] text-red-300 truncate">Error: {humanizeLastError(job.lastError)}</p>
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
                      onEdit={() => openEdit(job)}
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

      <ScheduleDetailSheet
        open={Boolean(selectedJob)}
        job={selectedJob}
        runs={selectedJob ? (runsByJob[selectedJob.id] ?? []) : []}
        loadingRuns={Boolean(selectedJob && loadingRunsId === selectedJob.id)}
        onClose={() => setSelectedJobId(null)}
        onLoadRuns={handleLoadRuns}
        onEdit={openEdit}
        onPause={onPause}
        onResume={onResume}
        onRunNow={onRunNow}
        onDelete={onDelete}
        onOpenSession={(sessionId, job) => {
          setSelectedJobId(null);
          onOpenSession(sessionId, job);
        }}
      />

      <ScheduleFormSheet
        open={showForm}
        editingJob={editingJob}
        projects={projects}
        generalDir={generalDir}
        activeSessionId={activeSessionId}
        activeSessionTitle={activeSessionTitle}
        onListModels={onListModels}
        onClose={() => {
          setShowForm(false);
          setEditingJob(null);
        }}
        onCreate={onCreate}
        onUpdate={onUpdate}
      />
    </div>
  );
}
