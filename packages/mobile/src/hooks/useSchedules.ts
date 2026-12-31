import { useCallback, useEffect, useState } from 'react';
import type {
  CreateScheduleRequest,
  DecideExternalApprovalRequest,
  HeldIssue,
  ReleaseHeldIssueResponse,
  ScheduleJob,
  ScheduleRun,
  UpdateScheduleRequest,
} from '@tillr/shared';
import type { TillrClient, StreamConnectionStatus } from '../api/client';
import { isActiveScheduleStatus } from '../schedules/scheduleFormat';

export interface UseSchedulesResult {
  jobs: ScheduleJob[];
  runsByJob: Record<string, ScheduleRun[]>;
  runUpdatedSeq: number;
  loading: boolean;
  error: string | null;
  streamStatus: StreamConnectionStatus | 'idle';
  refresh: () => Promise<void>;
  createSchedule: (req: CreateScheduleRequest) => Promise<ScheduleJob>;
  updateSchedule: (id: string, req: UpdateScheduleRequest) => Promise<ScheduleJob>;
  deleteSchedule: (id: string) => Promise<void>;
  pauseSchedule: (id: string) => Promise<ScheduleJob>;
  resumeSchedule: (id: string) => Promise<ScheduleJob>;
  runScheduleNow: (id: string) => Promise<ScheduleRun>;
  decideExternalApproval: (
    id: string,
    body: DecideExternalApprovalRequest,
  ) => Promise<ScheduleJob>;
  getScheduleRuns: (id: string) => Promise<ScheduleRun[]>;
  getScheduleHeldIssues: (id: string) => Promise<HeldIssue[]>;
  releaseScheduleHeldIssue: (
    id: string,
    issueNumber: number,
    confirmUnpublished?: boolean,
  ) => Promise<ReleaseHeldIssueResponse>;
}

function upsertJob(list: ScheduleJob[], job: ScheduleJob): ScheduleJob[] {
  const idx = list.findIndex((item) => item.id === job.id);
  if (idx === -1) return [job, ...list];
  const next = list.slice();
  next[idx] = job;
  return next;
}

function upsertRun(list: ScheduleRun[], run: ScheduleRun): ScheduleRun[] {
  const idx = list.findIndex((item) => item.id === run.id);
  if (idx === -1) return [run, ...list];
  const next = list.slice();
  next[idx] = run;
  return next;
}

export function sortJobs(jobs: ScheduleJob[]): ScheduleJob[] {
  return jobs.slice().sort((a, b) => {
    const aActive = isActiveScheduleStatus(a.status);
    const bActive = isActiveScheduleStatus(b.status);
    if (aActive !== bActive) {
      return aActive ? -1 : 1;
    }
    if (aActive) {
      const aNext = a.nextRunAt ? Date.parse(a.nextRunAt) : Number.NaN;
      const bNext = b.nextRunAt ? Date.parse(b.nextRunAt) : Number.NaN;
      const aHasNext = Number.isFinite(aNext);
      const bHasNext = Number.isFinite(bNext);
      if (aHasNext && bHasNext && aNext !== bNext) {
        return aNext - bNext;
      }
      if (aHasNext !== bHasNext) {
        return aHasNext ? -1 : 1;
      }
      const aUpd = Date.parse(a.updatedAt) || 0;
      const bUpd = Date.parse(b.updatedAt) || 0;
      return bUpd - aUpd;
    }
    const aTime = Date.parse(a.lastRunAt ?? a.updatedAt) || 0;
    const bTime = Date.parse(b.lastRunAt ?? b.updatedAt) || 0;
    return bTime - aTime;
  });
}

export function useSchedules(client: TillrClient | null): UseSchedulesResult {
  const [jobs, setJobs] = useState<ScheduleJob[]>([]);
  const [runsByJob, setRunsByJob] = useState<Record<string, ScheduleRun[]>>({});
  const [runUpdatedSeq, setRunUpdatedSeq] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [streamStatus, setStreamStatus] = useState<StreamConnectionStatus | 'idle'>('idle');

  const refresh = useCallback(async () => {
    if (!client || typeof client.listSchedules !== 'function') return;
    setLoading(true);
    setError(null);
    try {
      const res = await client.listSchedules();
      setJobs(sortJobs(res.jobs));
    } catch (err) {
      setError((err as Error).message || 'Failed to load schedules');
    } finally {
      setLoading(false);
    }
  }, [client]);

  useEffect(() => {
    if (!client || typeof client.connectSchedulesStream !== 'function') {
      setJobs([]);
      setRunsByJob({});
      setStreamStatus('idle');
      return;
    }

    let active = true;
    const conn = client.connectSchedulesStream({
      onStatus: (status) => {
        if (active) setStreamStatus(status);
      },
      onEvent: (ev) => {
        if (!active) return;
        if (ev.type === 'snapshot') {
          setJobs(sortJobs(ev.jobs));
          setError(null);
        } else if (ev.type === 'job_updated') {
          setJobs((prev) => sortJobs(upsertJob(prev, ev.job)));
        } else if (ev.type === 'job_deleted') {
          setJobs((prev) => prev.filter((item) => item.id !== ev.id));
          setRunsByJob((prev) => {
            if (!(ev.id in prev)) return prev;
            const next = { ...prev };
            delete next[ev.id];
            return next;
          });
        } else if (ev.type === 'run_updated') {
          setRunsByJob((prev) => ({
            ...prev,
            [ev.run.jobId]: upsertRun(prev[ev.run.jobId] ?? [], ev.run),
          }));
          setRunUpdatedSeq((prev) => prev + 1);
        }
      },
    });

    return () => {
      active = false;
      conn.close();
    };
  }, [client]);

  const createSchedule = useCallback(
    async (req: CreateScheduleRequest): Promise<ScheduleJob> => {
      if (!client) throw new Error('Not connected');
      const created = await client.createSchedule(req);
      setJobs((prev) => sortJobs(upsertJob(prev, created)));
      return created;
    },
    [client],
  );

  const updateSchedule = useCallback(
    async (id: string, req: UpdateScheduleRequest): Promise<ScheduleJob> => {
      if (!client) throw new Error('Not connected');
      const updated = await client.updateSchedule(id, req);
      setJobs((prev) => sortJobs(upsertJob(prev, updated)));
      return updated;
    },
    [client],
  );

  const deleteSchedule = useCallback(
    async (id: string): Promise<void> => {
      if (!client) throw new Error('Not connected');
      await client.deleteSchedule(id);
      setJobs((prev) => prev.filter((item) => item.id !== id));
      setRunsByJob((prev) => {
        if (!(id in prev)) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
    },
    [client],
  );

  const pauseSchedule = useCallback(
    async (id: string): Promise<ScheduleJob> => {
      if (!client) throw new Error('Not connected');
      const updated = await client.pauseSchedule(id);
      setJobs((prev) => sortJobs(upsertJob(prev, updated)));
      return updated;
    },
    [client],
  );

  const resumeSchedule = useCallback(
    async (id: string): Promise<ScheduleJob> => {
      if (!client) throw new Error('Not connected');
      const updated = await client.resumeSchedule(id);
      setJobs((prev) => sortJobs(upsertJob(prev, updated)));
      return updated;
    },
    [client],
  );

  const runScheduleNow = useCallback(
    async (id: string): Promise<ScheduleRun> => {
      if (!client) throw new Error('Not connected');
      const run = await client.runScheduleNow(id);
      setRunsByJob((prev) => ({
        ...prev,
        [id]: upsertRun(prev[id] ?? [], run),
      }));
      return run;
    },
    [client],
  );

  const decideExternalApproval = useCallback(
    async (id: string, body: DecideExternalApprovalRequest): Promise<ScheduleJob> => {
      if (!client) throw new Error('Not connected');
      try {
        const updated = await client.decideExternalApproval(id, body);
        setJobs((prev) => sortJobs(upsertJob(prev, updated)));
        return updated;
      } catch (err) {
        // No longer pending: reload so that the card matches the daemon.
        if ((err as { status?: number }).status === 409) await refresh();
        throw err;
      }
    },
    [client, refresh],
  );

  const getScheduleRuns = useCallback(
    async (id: string): Promise<ScheduleRun[]> => {
      if (!client) throw new Error('Not connected');
      const res = await client.getScheduleRuns(id);
      setRunsByJob((prev) => ({
        ...prev,
        [id]: res.runs,
      }));
      return res.runs;
    },
    [client],
  );

  const getScheduleHeldIssues = useCallback(
    async (id: string): Promise<HeldIssue[]> => {
      if (!client) throw new Error('Not connected');
      const res = await client.getScheduleHeldIssues(id);
      return res.heldIssues;
    },
    [client],
  );

  const releaseScheduleHeldIssue = useCallback(
    async (
      id: string,
      issueNumber: number,
      confirmUnpublished?: boolean,
    ): Promise<ReleaseHeldIssueResponse> => {
      if (!client) throw new Error('Not connected');
      return client.releaseScheduleHeldIssue(
        id,
        issueNumber,
        confirmUnpublished ? { confirmUnpublished: true } : undefined,
      );
    },
    [client],
  );

  return {
    jobs,
    runsByJob,
    runUpdatedSeq,
    loading,
    error,
    streamStatus,
    refresh,
    createSchedule,
    updateSchedule,
    deleteSchedule,
    pauseSchedule,
    resumeSchedule,
    runScheduleNow,
    decideExternalApproval,
    getScheduleRuns,
    getScheduleHeldIssues,
    releaseScheduleHeldIssue,
  };
}
