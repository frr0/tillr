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
import { CalendarClock, Pause, Play, Plus, RefreshCw, Zap } from 'lucide-react';
import { TillrWordmark } from '../components/TillrLogo';
import { ScheduleDetailSheet } from '../components/ScheduleDetailSheet';
import { ScheduleFormSheet, type ScheduleFormInitial } from '../components/ScheduleFormSheet';
import {
  formatActionSummary,
  formatTriggerSummary,
  formatScheduleSubtitle,
  isActiveScheduleStatus,
  isHistoryScheduleStatus,
  isIssueWorkerActionEnabled,
  scheduleStatusBadgeClass,
  scheduleStatusDotClass,
  scheduleStatusLabel,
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
  const [formInitial, setFormInitial] = useState<ScheduleFormInitial | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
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

  useEffect(() => {
    if (!onBackHandlerChange) return;
    const handler = () => {
      if (showForm) {
        setShowForm(false);
        setEditingJob(null);
        setFormInitial(null);
        return true;
      }
      if (selectedJob) {
        setSelectedJobId(null);
        return true;
      }
      return false;
    };
    onBackHandlerChange(handler);
    return () => onBackHandlerChange(null);
  }, [onBackHandlerChange, showForm, selectedJob]);

  const openCreate = () => {
    setEditingJob(null);
    setFormInitial(null);
    setShowForm(true);
  };

  const openEdit = (job: ScheduleJob) => {
    setSelectedJobId(null);
    setEditingJob(job);
    setFormInitial(null);
    setShowForm(true);
  };

  const quickAction = async (jobId: string, fn: () => Promise<unknown>, fallback: string) => {
    setBusyId(jobId);
    setActionError(null);
    try {
      await fn();
    } catch (err) {
      setActionError((err as Error).message || fallback);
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
            className="shrink-0 rounded-xl active:scale-95 transition-transform"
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
            className="w-10 h-10 flex items-center justify-center rounded-full text-zinc-400 hover:text-zinc-100 hover:bg-white/[0.06] active:scale-95 transition-all"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin text-zinc-300' : ''}`} />
          </button>
          <button
            type="button"
            onClick={openCreate}
            aria-label="New schedule"
            className="min-h-10 inline-flex items-center gap-1.5 rounded-full bg-accent hover:bg-accent-soft px-3.5 text-xs font-semibold text-white active:scale-95 transition-all"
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
                className={`min-h-10 shrink-0 inline-flex items-center gap-1.5 rounded-full px-3.5 text-xs font-medium border transition-colors ${
                  active
                    ? 'bg-white/[0.12] text-zinc-100 border-white/[0.2]'
                    : 'bg-[#111113] text-zinc-400 border-white/[0.06] hover:text-zinc-200 hover:bg-white/[0.05]'
                }`}
              >
                <span>{tab.label}</span>
                <span className="text-[11px] tabular-nums text-zinc-500">{counts[tab.id]}</span>
              </button>
            );
          })}
        </div>
      </div>

      <main className="flex-1 overflow-y-auto px-3.5 py-3 safe-bottom">
        {(error || actionError) && (
          <div
            role="alert"
            className="mb-3 rounded-xl bg-red-500/15 border border-red-500/30 px-3 py-2 text-xs text-red-200"
          >
            {actionError ?? error}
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
              className="min-h-11 inline-flex items-center gap-1.5 rounded-full bg-accent hover:bg-accent-soft px-4 text-xs font-semibold text-white transition-colors"
            >
              <Plus className="w-4 h-4" />
              Create schedule
            </button>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2.5">
            {visibleJobs.map((job) => {
              const isPaused = job.status === 'paused';
              const canTogglePause =
                job.status === 'paused' ||
                job.status === 'scheduled' ||
                job.status === 'waiting_quota';
              const disabled = busyId === job.id;

              return (
                <article
                  key={job.id}
                  className="rounded-2xl bg-[#111113] border border-white/[0.07] hover:border-white/[0.15] transition-colors flex flex-col"
                >
                  <button
                    type="button"
                    onClick={() => setSelectedJobId(job.id)}
                    className="w-full text-left p-3.5 space-y-2 flex-1"
                  >
                    <div className="flex items-start justify-between gap-2">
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

                    <p className="text-xs text-zinc-300 truncate">{formatScheduleSubtitle(job)}</p>
                    <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                      <p className="text-[11px] text-zinc-500 truncate">
                        {formatActionSummary(job.action)}
                        {job.action.kind === 'orch' && ` · ${formatTriggerSummary(job.trigger)}`}
                      </p>
                      {isIssueWorkerActionEnabled(job.action) && (
                        <span className="shrink-0 inline-flex items-center rounded-full border border-indigo-500/30 bg-indigo-500/15 px-1.5 py-0.5 text-[10px] font-medium text-indigo-300">
                          Issue worker
                        </span>
                      )}
                    </div>

                    {job.lastError && (
                      <p className="text-[11px] text-red-300 truncate">Error: {job.lastError}</p>
                    )}
                  </button>

                  <div className="flex items-center justify-end gap-1.5 px-3 pb-3 pt-1 border-t border-white/[0.05]">
                    {canTogglePause && (
                      <button
                        type="button"
                        disabled={disabled}
                        aria-label={`${isPaused ? 'Resume' : 'Pause'} ${job.name}`}
                        onClick={() =>
                          void quickAction(
                            job.id,
                            () => (isPaused ? onResume(job.id) : onPause(job.id)),
                            isPaused ? 'Failed to resume schedule.' : 'Failed to pause schedule.',
                          )
                        }
                        className="min-h-10 inline-flex items-center gap-1 rounded-lg bg-white/[0.06] hover:bg-white/[0.1] px-2.5 text-xs font-medium text-zinc-200 disabled:opacity-50 transition-colors"
                      >
                        {isPaused ? <Play className="w-3.5 h-3.5" /> : <Pause className="w-3.5 h-3.5" />}
                        {isPaused ? 'Resume' : 'Pause'}
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={disabled}
                      aria-label={`Run ${job.name} now`}
                      onClick={() =>
                        void quickAction(
                          job.id,
                          () => onRunNow(job.id),
                          'Failed to trigger schedule.',
                        )
                      }
                      className="min-h-10 inline-flex items-center gap-1 rounded-lg bg-accent/18 hover:bg-accent/28 border border-accent/35 px-2.5 text-xs font-semibold text-accent-soft disabled:opacity-50 transition-colors"
                    >
                      <Zap className="w-3.5 h-3.5" />
                      Run now
                    </button>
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
        initial={formInitial}
        projects={projects}
        generalDir={generalDir}
        activeSessionId={activeSessionId}
        activeSessionTitle={activeSessionTitle}
        onListModels={onListModels}
        onClose={() => {
          setShowForm(false);
          setEditingJob(null);
          setFormInitial(null);
        }}
        onCreate={onCreate}
        onUpdate={onUpdate}
      />
    </div>
  );
}
