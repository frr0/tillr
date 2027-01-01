import { describe, expect, it } from 'vitest';
import type { ScheduleIssueWorkerConfig, ScheduleJob } from '@tillr/shared';
import { initialSnapshots } from '../src/components/schedules/formModel';
import { buildAction, isFieldIssue } from '../src/components/schedules/formRequest';

const worker = {
  enabled: true,
  repo: 'o/r',
  order: 'oldest',
  skipWithOpenPr: true,
  pullRequests: { dependabot: true, autoMerge: false },
  issues: false,
  futureOption: { nested: 1 },
} as ScheduleIssueWorkerConfig;

const makeJob = (issueWorker: ScheduleIssueWorkerConfig): ScheduleJob => ({
  id: 'job-1',
  name: 'Worker',
  trigger: { kind: 'quota_paced', buckets: [{ bucket: 'claude', enabled: true, priority: 1 }] },
  action: { kind: 'new_session', cwd: '/repo', agent: 'claude', prompt: 'Go', issueWorker },
  missedPolicy: 'skip',
  status: 'scheduled',
  createdAt: '2026-12-31T08:00:00Z',
  updatedAt: '2026-12-31T08:00:00Z',
  runCount: 0,
});

const savedWorker = (job: ScheduleJob, issueWorkerEnabled: boolean) => {
  const { action } = initialSnapshots(job, null, '/x');
  const built = buildAction(
    { ...action, prompt: 'Changed', issueWorkerEnabled },
    { isQuotaPaced: true, pacedBuckets: [], editingJob: job, availableEfforts: [] },
  );
  if (isFieldIssue(built) || built.kind !== 'new_session') throw new Error('unexpected result');
  return built.issueWorker;
};

describe('issue worker options', () => {
  it('survive an edit of the prompt', () => {
    expect(savedWorker(makeJob(worker), true)).toStrictEqual(worker);
  });

  it('survive saving with the worker turned off', () => {
    expect(savedWorker(makeJob(worker), false)).toStrictEqual({ ...worker, enabled: false });
  });
});
