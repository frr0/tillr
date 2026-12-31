import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import type {
  HeldIssue,
  ReleaseHeldIssueResponse,
  ScheduleJob,
  ScheduleRun,
  ScheduleStreamEvent,
} from '@tillr/shared';
import { ScheduleDetailSheet } from '../src/components/ScheduleDetailSheet';
import { SchedulesScreen } from '../src/screens/SchedulesScreen';
import { useSchedules } from '../src/hooks/useSchedules';
import type { TillrClient } from '../src/api/client';
import {
  formatHeldIssueMeta,
  formatHeldIssueReason,
  heldIssueDotClass,
  isUnpublishedWorkConfirmError,
} from '../src/schedules/scheduleFormat';
import { dismissTopLayer } from '../src/components/schedules/layers';

const projects = [{ name: 'shellgui', path: '/home/u/shellgui' }];

const makeIssueWorkerJob = (over: Partial<ScheduleJob> = {}): ScheduleJob => ({
  id: 'job-iw',
  name: 'Issue Worker',
  trigger: {
    kind: 'quota_paced',
    buckets: [{ bucket: 'claude', enabled: true }],
  },
  action: {
    kind: 'new_session',
    cwd: '/home/u/shellgui',
    agent: 'claude',
    prompt: '',
    worktree: true,
    issueWorker: { enabled: true },
  },
  missedPolicy: 'skip',
  status: 'waiting_quota',
  createdAt: '2026-12-27T08:00:00Z',
  updatedAt: '2026-12-27T08:30:00Z',
  quotaStatus: {
    reason: 'Waiting for Off-peak window',
    decision: {
      shouldRun: false,
      reason: 'Waiting for Off-peak window',
      candidates: [],
    },
  },
  runCount: 3,
  ...over,
});

const makeHeld = (over: Partial<HeldIssue> = {}): HeldIssue => ({
  issueNumber: 101,
  issueTitle: 'Add held issues UI',
  runId: 'run-101',
  jobId: 'job-iw',
  jobName: 'Issue Worker',
  sessionId: 'sess-101',
  runStatus: 'completed',
  startedAt: Date.parse('2026-12-27T08:00:00Z'),
  finishedAt: Date.parse('2026-12-27T08:15:00Z'),
  reason: 'completed_worktree',
  hasUnpublishedWork: false,
  releasable: true,
  worktreePath: '/tmp/wt-101',
  ...over,
});

const makeRun = (over: Partial<ScheduleRun> = {}): ScheduleRun => ({
  id: 'run-1',
  jobId: 'job-iw',
  status: 'completed',
  triggeredAt: '2026-12-27T08:00:00Z',
  completedAt: '2026-12-27T08:15:00Z',
  triggerReason: 'quota_paced',
  ...over,
});

const confirmError = () =>
  Object.assign(new Error('Worktree has unpublished changes'), {
    status: 409,
    code: 'unpublished_work_confirmation_required',
  });

describe('held issue formatters', () => {
  const now = Date.parse('2026-12-27T08:30:00Z');

  it('formats all four hold reasons including clean and dirty completed_worktree', () => {
    expect(
      formatHeldIssueReason({ reason: 'in_progress', hasUnpublishedWork: false }),
    ).toBe('Run in progress');
    expect(
      formatHeldIssueReason({ reason: 'completed_worktree', hasUnpublishedWork: false }),
    ).toBe('Worktree still on disk');
    expect(
      formatHeldIssueReason({ reason: 'completed_worktree', hasUnpublishedWork: true }),
    ).toBe('Completed run — worktree has uncommitted or unpushed changes');
    expect(
      formatHeldIssueReason({ reason: 'unpublished_work', hasUnpublishedWork: true }),
    ).toBe('Failed run — worktree has uncommitted or unpushed changes');
    expect(
      formatHeldIssueReason({
        reason: 'unpublished_work',
        hasUnpublishedWork: true,
        runStatus: 'cancelled',
      }),
    ).toBe('Cancelled run — worktree has uncommitted or unpushed changes');
    expect(
      formatHeldIssueReason({ reason: 'live_chat', hasUnpublishedWork: false }),
    ).toBe('Completed run — chat is still active');
  });

  it('maps hold reasons to muted status dot tokens', () => {
    expect(heldIssueDotClass({ reason: 'in_progress', hasUnpublishedWork: false })).toBe(
      'before:bg-success',
    );
    expect(heldIssueDotClass({ reason: 'completed_worktree', hasUnpublishedWork: false })).toBe(
      'before:bg-warning',
    );
    expect(heldIssueDotClass({ reason: 'completed_worktree', hasUnpublishedWork: true })).toBe(
      'before:bg-warning',
    );
    expect(heldIssueDotClass({ reason: 'unpublished_work', hasUnpublishedWork: true })).toBe(
      'before:bg-danger',
    );
    expect(heldIssueDotClass({ reason: 'live_chat', hasUnpublishedWork: false })).toBe(
      'before:bg-warning',
    );
  });

  it('formats meta line with verb, relative time, and optional cross-job attribution', () => {
    expect(formatHeldIssueMeta(makeHeld(), 'job-iw', now)).toBe('Completed 15m ago');
    expect(
      formatHeldIssueMeta(
        makeHeld({
          reason: 'unpublished_work',
          runStatus: 'cancelled',
          finishedAt: Date.parse('2026-12-27T08:20:00Z'),
        }),
        'job-iw',
        now,
      ),
    ).toBe('Cancelled 10m ago');
    expect(
      formatHeldIssueMeta(
        makeHeld({
          reason: 'in_progress',
          runStatus: 'running',
          startedAt: Date.parse('2026-12-27T08:25:00Z'),
          finishedAt: undefined,
        }),
        'job-iw',
        now,
      ),
    ).toBe('Started 5m ago');
    expect(
      formatHeldIssueMeta(
        makeHeld({
          reason: 'unpublished_work',
          runStatus: 'failed',
          jobId: 'job-other',
          jobName: 'Nightly Worker',
        }),
        'job-iw',
        now,
      ),
    ).toBe('Failed 15m ago · via Nightly Worker');
  });

  it('detects unpublished_work_confirmation_required error code', () => {
    expect(isUnpublishedWorkConfirmError(confirmError())).toBe(true);
    expect(
      isUnpublishedWorkConfirmError(
        Object.assign(new Error('In progress'), { status: 409, code: 'in_progress' }),
      ),
    ).toBe(false);
    expect(isUnpublishedWorkConfirmError(new Error('boom'))).toBe(false);
  });
});

describe('ScheduleDetailSheet held issues section', () => {
  const renderSheet = (over: Partial<Parameters<typeof ScheduleDetailSheet>[0]> = {}) => {
    const onOpenSession = vi.fn();
    const onReleaseHeldIssue = vi.fn<
      (jobId: string, issueNumber: number, confirmUnpublished?: boolean) => Promise<ReleaseHeldIssueResponse>
    >(async (_jobId, issueNumber) => ({
      released: true,
      issueNumber,
      heldIssues: [],
    }));
    const onClose = vi.fn();
    const result = render(
      <ScheduleDetailSheet
        open
        job={makeIssueWorkerJob()}
        runs={[makeRun()]}
        onClose={onClose}
        onLoadRuns={vi.fn(async () => [])}
        onReleaseHeldIssue={onReleaseHeldIssue}
        onEdit={vi.fn()}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onRunNow={vi.fn()}
        onDelete={vi.fn()}
        onOpenSession={onOpenSession}
        {...over}
      />,
    );
    return { ...result, onOpenSession, onReleaseHeldIssue, onClose };
  };

  it('hides the section when not an issue-worker job or when empty without error', () => {
    const { rerender } = renderSheet({ heldIssues: [], heldError: null });
    expect(screen.queryByRole('region', { name: 'Held issues' })).not.toBeInTheDocument();

    rerender(
      <ScheduleDetailSheet
        open
        job={makeIssueWorkerJob({
          action: { kind: 'shell', cwd: '/home/u/shellgui', command: 'echo hi' },
        })}
        runs={[]}
        heldIssues={[makeHeld()]}
        onClose={vi.fn()}
        onLoadRuns={vi.fn(async () => [])}
        onEdit={vi.fn()}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onRunNow={vi.fn()}
        onDelete={vi.fn()}
        onOpenSession={vi.fn()}
      />,
    );
    expect(screen.queryByRole('region', { name: 'Held issues' })).not.toBeInTheDocument();
  });

  it('renders between Why waiting and Run history with all four hold reasons and actions', () => {
    const job = makeIssueWorkerJob();
    const items: HeldIssue[] = [
      makeHeld({
        issueNumber: 1,
        issueTitle: 'Active run',
        runId: 'r1',
        reason: 'in_progress',
        runStatus: 'running',
        releasable: false,
        sessionId: 'sess-1',
      }),
      makeHeld({
        issueNumber: 2,
        issueTitle: 'Clean worktree',
        runId: 'r2',
        reason: 'completed_worktree',
        hasUnpublishedWork: false,
        sessionId: undefined,
      }),
      makeHeld({
        issueNumber: 3,
        issueTitle: 'Dirty completed',
        runId: 'r3',
        reason: 'completed_worktree',
        hasUnpublishedWork: true,
        sessionId: 'sess-3',
      }),
      makeHeld({
        issueNumber: 4,
        issueTitle: 'Failed dirty',
        runId: 'r4',
        reason: 'unpublished_work',
        runStatus: 'failed',
        hasUnpublishedWork: true,
        jobId: 'job-other',
        jobName: 'Other Worker',
        sessionId: 'sess-4',
      }),
      makeHeld({
        issueNumber: 5,
        issueTitle: undefined,
        runId: 'r5',
        reason: 'live_chat',
        sessionId: 'sess-5',
      }),
    ];

    const { onOpenSession } = renderSheet({ job, heldIssues: items });

    const whyWaiting = screen.getByRole('region', { name: 'Scheduler decision' });
    const heldRegion = screen.getByRole('region', { name: 'Held issues' });
    const runHistoryHeading = screen.getByRole('button', { name: 'Run history' });

    // DOM order: Why waiting < Held issues < Run history
    expect(whyWaiting.compareDocumentPosition(heldRegion) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(heldRegion.compareDocumentPosition(runHistoryHeading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    expect(within(heldRegion).getByRole('button', { name: 'Held issues (5)' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    expect(within(heldRegion).getByText('#1 Active run')).toBeInTheDocument();
    expect(within(heldRegion).getByText('Run in progress')).toBeInTheDocument();
    expect(within(heldRegion).getByText('#2 Clean worktree')).toBeInTheDocument();
    expect(within(heldRegion).getByText('Worktree still on disk')).toBeInTheDocument();
    expect(within(heldRegion).getByText('#3 Dirty completed')).toBeInTheDocument();
    expect(
      within(heldRegion).getByText('Completed run — worktree has uncommitted or unpushed changes'),
    ).toBeInTheDocument();
    expect(within(heldRegion).getByText('#4 Failed dirty')).toBeInTheDocument();
    expect(
      within(heldRegion).getByText('Failed run — worktree has uncommitted or unpushed changes'),
    ).toBeInTheDocument();
    expect(within(heldRegion).getByText(/via Other Worker/)).toBeInTheDocument();
    expect(within(heldRegion).getByText('#5')).toBeInTheDocument();
    expect(within(heldRegion).getByText('Completed run — chat is still active')).toBeInTheDocument();

    // #1 has disabled Release button; #2 has no Open chat button
    const releaseButtons = within(heldRegion).getAllByRole('button', { name: 'Release' });
    expect(releaseButtons[0]).toBeDisabled();
    expect(releaseButtons[1]).not.toBeDisabled();

    const openButtons = within(heldRegion).getAllByRole('button', { name: 'Open chat' });
    expect(openButtons).toHaveLength(4);
    fireEvent.click(openButtons[0]);
    expect(onOpenSession).toHaveBeenCalledWith('sess-1', job);
  });

  it('releases clean held issue immediately and shows notice', async () => {
    const job = makeIssueWorkerJob();
    const { onReleaseHeldIssue } = renderSheet({
      job,
      heldIssues: [makeHeld({ issueNumber: 42, hasUnpublishedWork: false, releasable: true })],
    });

    const heldRegion = screen.getByRole('region', { name: 'Held issues' });
    fireEvent.click(within(heldRegion).getByRole('button', { name: 'Release' }));

    await waitFor(() => {
      expect(onReleaseHeldIssue).toHaveBeenCalledWith('job-iw', 42, false);
    });
    expect(await screen.findByRole('status')).toHaveTextContent(
      'Released #42. Worktree and branch were kept on disk.',
    );
  });

  it('opens inline confirmation for unpublished work, supports Cancel and Release anyway', async () => {
    const { onReleaseHeldIssue } = renderSheet({
      heldIssues: [
        makeHeld({
          issueNumber: 77,
          reason: 'unpublished_work',
          runStatus: 'failed',
          hasUnpublishedWork: true,
          releasable: true,
        }),
      ],
    });

    const heldRegion = screen.getByRole('region', { name: 'Held issues' });
    fireEvent.click(within(heldRegion).getByRole('button', { name: 'Release' }));
    expect(onReleaseHeldIssue).not.toHaveBeenCalled();

    expect(
      within(heldRegion).getByText(
        'This worktree has uncommitted or unpushed changes. Releasing #77 lets another run pick it up; the existing worktree and branch will not be deleted.',
      ),
    ).toBeInTheDocument();

    fireEvent.click(within(heldRegion).getByRole('button', { name: 'Cancel' }));
    expect(within(heldRegion).queryByRole('button', { name: 'Release anyway' })).not.toBeInTheDocument();
    expect(onReleaseHeldIssue).not.toHaveBeenCalled();

    fireEvent.click(within(heldRegion).getByRole('button', { name: 'Release' }));
    fireEvent.click(within(heldRegion).getByRole('button', { name: 'Release anyway' }));

    await waitFor(() => {
      expect(onReleaseHeldIssue).toHaveBeenCalledWith('job-iw', 77, true);
    });
    expect(await screen.findByRole('status')).toHaveTextContent(
      'Released #77. Worktree and branch were kept on disk.',
    );
  });

  it('falls back to inline confirmation when server returns 409 unpublished_work_confirmation_required', async () => {
    const onReleaseHeldIssue = vi
      .fn<
        (jobId: string, issueNumber: number, confirmUnpublished?: boolean) => Promise<ReleaseHeldIssueResponse>
      >()
      .mockRejectedValueOnce(confirmError())
      .mockResolvedValueOnce({ released: true, issueNumber: 88, heldIssues: [] });

    renderSheet({
      heldIssues: [makeHeld({ issueNumber: 88, hasUnpublishedWork: false, releasable: true })],
      onReleaseHeldIssue,
    });

    const heldRegion = screen.getByRole('region', { name: 'Held issues' });
    fireEvent.click(within(heldRegion).getByRole('button', { name: 'Release' }));

    expect(
      await within(heldRegion).findByText(/This worktree has uncommitted or unpushed changes\. Releasing #88/),
    ).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    fireEvent.click(within(heldRegion).getByRole('button', { name: 'Release anyway' }));
    await waitFor(() => {
      expect(onReleaseHeldIssue).toHaveBeenNthCalledWith(1, 'job-iw', 88, false);
      expect(onReleaseHeldIssue).toHaveBeenNthCalledWith(2, 'job-iw', 88, true);
    });
  });

  it('clears inline confirmation when closing detail or switching job', () => {
    const item = makeHeld({
      issueNumber: 55,
      reason: 'unpublished_work',
      hasUnpublishedWork: true,
    });
    const jobA = makeIssueWorkerJob({ id: 'job-a', name: 'Job A' });
    const jobB = makeIssueWorkerJob({ id: 'job-b', name: 'Job B' });

    const { rerender } = renderSheet({ job: jobA, heldIssues: [item] });
    fireEvent.click(screen.getByRole('button', { name: 'Release' }));
    expect(screen.getByRole('button', { name: 'Release anyway' })).toBeInTheDocument();

    // Switching job clears confirmation
    rerender(
      <ScheduleDetailSheet
        open
        job={jobB}
        runs={[]}
        heldIssues={[item]}
        onClose={vi.fn()}
        onLoadRuns={vi.fn(async () => [])}
        onReleaseHeldIssue={vi.fn()}
        onEdit={vi.fn()}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onRunNow={vi.fn()}
        onDelete={vi.fn()}
        onOpenSession={vi.fn()}
      />,
    );
    expect(screen.queryByRole('button', { name: 'Release anyway' })).not.toBeInTheDocument();

    // Closing and reopening same job clears confirmation
    fireEvent.click(screen.getByRole('button', { name: 'Release' }));
    expect(screen.getByRole('button', { name: 'Release anyway' })).toBeInTheDocument();
    rerender(
      <ScheduleDetailSheet
        open={false}
        job={jobB}
        runs={[]}
        heldIssues={[item]}
        onClose={vi.fn()}
        onLoadRuns={vi.fn(async () => [])}
        onReleaseHeldIssue={vi.fn()}
        onEdit={vi.fn()}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onRunNow={vi.fn()}
        onDelete={vi.fn()}
        onOpenSession={vi.fn()}
      />,
    );
    rerender(
      <ScheduleDetailSheet
        open
        job={jobB}
        runs={[]}
        heldIssues={[item]}
        onClose={vi.fn()}
        onLoadRuns={vi.fn(async () => [])}
        onReleaseHeldIssue={vi.fn()}
        onEdit={vi.fn()}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onRunNow={vi.fn()}
        onDelete={vi.fn()}
        onOpenSession={vi.fn()}
      />,
    );
    expect(screen.queryByRole('button', { name: 'Release anyway' })).not.toBeInTheDocument();
  });

  it('shows heldError inside Held issues section even when heldIssues is empty', () => {
    renderSheet({ heldIssues: [], heldError: 'Failed to load held issues.' });
    const heldRegion = screen.getByRole('region', { name: 'Held issues' });
    expect(within(heldRegion).getByRole('button', { name: 'Held issues (0)' })).toBeInTheDocument();
    expect(within(heldRegion).getByRole('alert')).toHaveTextContent('Failed to load held issues.');
  });

  it('cancels inline confirmation on Escape or Android Back without closing the sheet', () => {
    const { onClose } = renderSheet({
      heldIssues: [
        makeHeld({
          issueNumber: 61,
          reason: 'unpublished_work',
          runStatus: 'failed',
          hasUnpublishedWork: true,
          releasable: true,
        }),
      ],
    });

    fireEvent.click(screen.getByRole('button', { name: 'Release' }));
    expect(screen.getByRole('button', { name: 'Release anyway' })).toBeInTheDocument();

    // Escape cancels inline confirmation only
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('button', { name: 'Release anyway' })).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();

    // Android Back (dismissTopLayer) cancels inline confirmation only
    fireEvent.click(screen.getByRole('button', { name: 'Release' }));
    expect(screen.getByRole('button', { name: 'Release anyway' })).toBeInTheDocument();
    act(() => {
      expect(dismissTopLayer()).toBe(true);
    });
    expect(screen.queryByRole('button', { name: 'Release anyway' })).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  it('clears inline confirmation on non-confirmation error, item disappearing, or becoming non-releasable', async () => {
    const dirtyItem = makeHeld({
      issueNumber: 62,
      reason: 'unpublished_work',
      hasUnpublishedWork: true,
      releasable: true,
    });
    const onReleaseHeldIssue = vi.fn().mockRejectedValueOnce(
      Object.assign(new Error('Run started'), { status: 409, code: 'in_progress' }),
    );
    const { rerender } = renderSheet({
      heldIssues: [dirtyItem],
      onReleaseHeldIssue,
    });

    // Non-confirmation error clears inline confirm and shows alert
    fireEvent.click(screen.getByRole('button', { name: 'Release' }));
    fireEvent.click(screen.getByRole('button', { name: 'Release anyway' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Run started');
    expect(screen.queryByRole('button', { name: 'Release anyway' })).not.toBeInTheDocument();

    // Item disappearing clears inline confirm
    fireEvent.click(screen.getByRole('button', { name: 'Release' }));
    expect(screen.getByRole('button', { name: 'Release anyway' })).toBeInTheDocument();
    rerender(
      <ScheduleDetailSheet
        open
        job={makeIssueWorkerJob()}
        runs={[]}
        heldIssues={[]}
        onClose={vi.fn()}
        onLoadRuns={vi.fn(async () => [])}
        onReleaseHeldIssue={onReleaseHeldIssue}
        onEdit={vi.fn()}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onRunNow={vi.fn()}
        onDelete={vi.fn()}
        onOpenSession={vi.fn()}
      />,
    );
    rerender(
      <ScheduleDetailSheet
        open
        job={makeIssueWorkerJob()}
        runs={[]}
        heldIssues={[dirtyItem]}
        onClose={vi.fn()}
        onLoadRuns={vi.fn(async () => [])}
        onReleaseHeldIssue={onReleaseHeldIssue}
        onEdit={vi.fn()}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onRunNow={vi.fn()}
        onDelete={vi.fn()}
        onOpenSession={vi.fn()}
      />,
    );
    expect(screen.queryByRole('button', { name: 'Release anyway' })).not.toBeInTheDocument();

    // Item becoming non-releasable clears inline confirm
    fireEvent.click(screen.getByRole('button', { name: 'Release' }));
    expect(screen.getByRole('button', { name: 'Release anyway' })).toBeInTheDocument();
    rerender(
      <ScheduleDetailSheet
        open
        job={makeIssueWorkerJob()}
        runs={[]}
        heldIssues={[{ ...dirtyItem, releasable: false }]}
        onClose={vi.fn()}
        onLoadRuns={vi.fn(async () => [])}
        onReleaseHeldIssue={onReleaseHeldIssue}
        onEdit={vi.fn()}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onRunNow={vi.fn()}
        onDelete={vi.fn()}
        onOpenSession={vi.fn()}
      />,
    );
    expect(screen.queryByRole('button', { name: 'Release anyway' })).not.toBeInTheDocument();
  });

  it('shows already released notice when daemon returns released: false', async () => {
    const onReleaseHeldIssue = vi.fn(async (_jobId: string, issueNumber: number) => ({
      released: false,
      issueNumber,
      heldIssues: [],
    }));
    renderSheet({
      heldIssues: [makeHeld({ issueNumber: 63, hasUnpublishedWork: false, releasable: true })],
      onReleaseHeldIssue,
    });

    fireEvent.click(screen.getByRole('button', { name: 'Release' }));
    expect(await screen.findByRole('status')).toHaveTextContent('#63 was already released.');
  });
});

describe('SchedulesScreen held issues loading & release wiring', () => {
  it('loads held issues on open, reloads on runUpdatedSeq, updates on release, and skips non-worker jobs', async () => {
    const workerJob = makeIssueWorkerJob({ id: 'job-w', name: 'Worker Job' });
    const shellJob = makeIssueWorkerJob({
      id: 'job-s',
      name: 'Shell Job',
      action: { kind: 'shell', cwd: '/home/u/shellgui', command: 'echo ok' },
    });

    const onLoadHeldIssues = vi
      .fn<(id: string) => Promise<HeldIssue[]>>()
      .mockResolvedValueOnce([makeHeld({ issueNumber: 12, issueTitle: 'Initial' })])
      .mockResolvedValueOnce([makeHeld({ issueNumber: 13, issueTitle: 'Updated' })]);
    const onReleaseHeldIssue = vi.fn(async (_jobId: string, issueNumber: number) => ({
      released: true,
      issueNumber,
      heldIssues: [],
    }));

    const { rerender } = render(
      <SchedulesScreen
        jobs={[workerJob, shellJob]}
        runsByJob={{}}
        runUpdatedSeq={0}
        loading={false}
        projects={projects}
        onOpenDrawer={vi.fn()}
        onRefresh={vi.fn()}
        onCreate={vi.fn()}
        onUpdate={vi.fn()}
        onDelete={vi.fn()}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onRunNow={vi.fn()}
        onLoadRuns={vi.fn(async () => [])}
        onLoadHeldIssues={onLoadHeldIssues}
        onReleaseHeldIssue={onReleaseHeldIssue}
        onOpenSession={vi.fn()}
      />,
    );

    // Non-issue-worker job does not trigger held-issues load
    fireEvent.click(screen.getByText('Shell Job'));
    expect(onLoadHeldIssues).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));

    // Issue-worker job triggers load on open
    fireEvent.click(screen.getByText('Worker Job'));
    await waitFor(() => expect(onLoadHeldIssues).toHaveBeenCalledTimes(1));
    expect(onLoadHeldIssues).toHaveBeenLastCalledWith('job-w');
    expect(await screen.findByText('#12 Initial')).toBeInTheDocument();

    // run_updated stream increment reloads held issues while detail is open
    rerender(
      <SchedulesScreen
        jobs={[workerJob, shellJob]}
        runsByJob={{}}
        runUpdatedSeq={1}
        loading={false}
        projects={projects}
        onOpenDrawer={vi.fn()}
        onRefresh={vi.fn()}
        onCreate={vi.fn()}
        onUpdate={vi.fn()}
        onDelete={vi.fn()}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onRunNow={vi.fn()}
        onLoadRuns={vi.fn(async () => [])}
        onLoadHeldIssues={onLoadHeldIssues}
        onReleaseHeldIssue={onReleaseHeldIssue}
        onOpenSession={vi.fn()}
      />,
    );
    await waitFor(() => expect(onLoadHeldIssues).toHaveBeenCalledTimes(2));
    expect(await screen.findByText('#13 Updated')).toBeInTheDocument();

    // Releasing updates the list from the response
    fireEvent.click(screen.getByRole('button', { name: 'Release' }));
    await waitFor(() => expect(onReleaseHeldIssue).toHaveBeenCalledWith('job-w', 13, false));
    expect(await screen.findByRole('status')).toHaveTextContent(
      'Released #13. Worktree and branch were kept on disk.',
    );
    expect(screen.queryByRole('region', { name: 'Held issues' })).not.toBeInTheDocument();
  });

  it('ignores stale held-issues response after a newer request completes', async () => {
    const job = makeIssueWorkerJob({ id: 'job-race', name: 'Race Job' });
    let resolveFirst!: (items: HeldIssue[]) => void;
    let resolveSecond!: (items: HeldIssue[]) => void;
    const onLoadHeldIssues = vi
      .fn<(id: string) => Promise<HeldIssue[]>>()
      .mockImplementationOnce(() => new Promise((r) => { resolveFirst = r; }))
      .mockImplementationOnce(() => new Promise((r) => { resolveSecond = r; }));

    const { rerender } = render(
      <SchedulesScreen
        jobs={[job]}
        runsByJob={{}}
        runUpdatedSeq={0}
        loading={false}
        projects={projects}
        initialSelectedJobId="job-race"
        onOpenDrawer={vi.fn()}
        onRefresh={vi.fn()}
        onCreate={vi.fn()}
        onUpdate={vi.fn()}
        onDelete={vi.fn()}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onRunNow={vi.fn()}
        onLoadRuns={vi.fn(async () => [])}
        onLoadHeldIssues={onLoadHeldIssues}
        onOpenSession={vi.fn()}
      />,
    );

    rerender(
      <SchedulesScreen
        jobs={[job]}
        runsByJob={{}}
        runUpdatedSeq={1}
        loading={false}
        projects={projects}
        initialSelectedJobId={null}
        onOpenDrawer={vi.fn()}
        onRefresh={vi.fn()}
        onCreate={vi.fn()}
        onUpdate={vi.fn()}
        onDelete={vi.fn()}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onRunNow={vi.fn()}
        onLoadRuns={vi.fn(async () => [])}
        onLoadHeldIssues={onLoadHeldIssues}
        onOpenSession={vi.fn()}
      />,
    );

    await act(async () => {
      resolveSecond([makeHeld({ issueNumber: 20, issueTitle: 'Fresh' })]);
    });
    expect(await screen.findByText('#20 Fresh')).toBeInTheDocument();

    await act(async () => {
      resolveFirst([makeHeld({ issueNumber: 10, issueTitle: 'Stale' })]);
    });
    expect(screen.getByText('#20 Fresh')).toBeInTheDocument();
    expect(screen.queryByText('#10 Stale')).not.toBeInTheDocument();
  });
});

describe('useSchedules held issues methods', () => {
  it('calls client held-issue endpoints and increments runUpdatedSeq on run_updated', async () => {
    let onEvent: ((ev: ScheduleStreamEvent) => void) | null = null;
    const item = makeHeld({ issueNumber: 9 });
    const fakeClient = {
      connectSchedulesStream: vi.fn((handlers: { onEvent: (ev: ScheduleStreamEvent) => void }) => {
        onEvent = handlers.onEvent;
        return { close: vi.fn() };
      }),
      listSchedules: vi.fn(async () => ({ jobs: [] })),
      getScheduleHeldIssues: vi.fn(async () => ({ heldIssues: [item] })),
      releaseScheduleHeldIssue: vi.fn(async (_id: string, issueNumber: number) => ({
        released: true,
        issueNumber,
        heldIssues: [],
      })),
    } as unknown as TillrClient;

    const { result } = renderHook(() => useSchedules(fakeClient));
    expect(result.current.runUpdatedSeq).toBe(0);

    act(() => {
      onEvent?.({ type: 'run_updated', run: makeRun({ id: 'r-stream', jobId: 'job-iw' }) });
    });
    expect(result.current.runUpdatedSeq).toBe(1);

    const list = await result.current.getScheduleHeldIssues('job-iw');
    expect(fakeClient.getScheduleHeldIssues).toHaveBeenCalledWith('job-iw');
    expect(list).toEqual([item]);

    await result.current.releaseScheduleHeldIssue('job-iw', 9, false);
    expect(fakeClient.releaseScheduleHeldIssue).toHaveBeenLastCalledWith('job-iw', 9, undefined);

    await result.current.releaseScheduleHeldIssue('job-iw', 9, true);
    expect(fakeClient.releaseScheduleHeldIssue).toHaveBeenLastCalledWith('job-iw', 9, {
      confirmUnpublished: true,
    });
  });
});
