import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import type { PendingExternalApproval, ScheduleJob } from '@tillr/shared';
import { TillrClient } from '../src/api/client';
import { useSchedules } from '../src/hooks/useSchedules';
import { SchedulesScreen } from '../src/screens/SchedulesScreen';
import { ScheduleFormSheet } from '../src/components/ScheduleFormSheet';
import { initialSnapshots } from '../src/components/schedules/formModel';
import { buildAction, isFieldIssue } from '../src/components/schedules/formRequest';
import {
  extractTapTarget,
  formatNotificationTitle,
  isExternalApprovalNotification,
} from '../src/notifications';

const TOGGLE = "Ask before touching others' GitHub issues and PRs";
const projects = [{ name: 'shellgui', path: '/home/u/shellgui' }];

const pending: PendingExternalApproval = {
  key: 'o/r#12',
  kind: 'issue',
  number: 12,
  title: 'Fix the bug',
  author: 'alice',
  url: 'https://github.com/o/r/issues/12',
  requestedAt: '2026-12-31T08:00:00Z',
};

const makeJob = (over: Partial<ScheduleJob> = {}): ScheduleJob => ({
  id: 'job-1',
  name: 'Nightly',
  trigger: { kind: 'interval', everyMs: 3_600_000 },
  action: {
    kind: 'new_session',
    cwd: '/home/u/shellgui',
    agent: 'claude',
    prompt: 'Go',
    requireApprovalForExternalGithub: true,
  },
  missedPolicy: 'skip',
  status: 'scheduled',
  createdAt: '2026-12-31T08:00:00Z',
  updatedAt: '2026-12-31T08:00:00Z',
  runCount: 0,
  ...over,
});

const build = (job: ScheduleJob, patch = {}) => {
  const { action } = initialSnapshots(job, null, '/x');
  const built = buildAction(
    { ...action, ...patch },
    { isQuotaPaced: false, pacedBuckets: [], editingJob: job, availableEfforts: [] },
  );
  if (isFieldIssue(built)) throw new Error(built.message);
  return built;
};

describe('serialization', () => {
  it('loads the flag and sends it only when on', () => {
    expect(build(makeJob())).toHaveProperty('requireApprovalForExternalGithub', true);
    expect(build(makeJob(), { requireApprovalForExternalGithub: false })).not.toHaveProperty(
      'requireApprovalForExternalGithub',
    );
  });

  it('keeps it for follow_up and drops it for shell and orch', () => {
    const on = { followUpSessionId: 's1', shellCommand: 'ls' };
    expect(build(makeJob(), { ...on, actionTab: 'follow_up' })).toHaveProperty(
      'requireApprovalForExternalGithub',
      true,
    );
    for (const actionTab of ['shell', 'orch']) {
      expect(build(makeJob(), { ...on, actionTab })).not.toHaveProperty(
        'requireApprovalForExternalGithub',
      );
    }
  });

  it('removes the flag when an edit turns it off', async () => {
    const onUpdate = vi.fn(async () => makeJob());
    render(
      <ScheduleFormSheet
        open
        editingJob={makeJob()}
        projects={projects}
        onClose={vi.fn()}
        onCreate={vi.fn()}
        onUpdate={onUpdate}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /^Options/ }));
    const toggle = screen.getByRole('switch', { name: TOGGLE });
    expect(toggle).toBeChecked();
    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(onUpdate).toHaveBeenCalled());
    const [, patch] = onUpdate.mock.calls[0] as unknown as [string, { action: object }];
    expect(patch.action).toMatchObject({ kind: 'new_session' });
    expect(patch.action).not.toHaveProperty('requireApprovalForExternalGithub');
  });
});

function renderScreen(job: ScheduleJob, onDecide = vi.fn(async () => job)) {
  render(
    <SchedulesScreen
      jobs={[job]}
      runsByJob={{}}
      loading={false}
      error={null}
      projects={projects}
      initialSelectedJobId={job.id}
      onOpenDrawer={vi.fn()}
      onRefresh={vi.fn(async () => {})}
      onCreate={vi.fn()}
      onUpdate={vi.fn()}
      onDelete={vi.fn()}
      onPause={vi.fn()}
      onResume={vi.fn()}
      onRunNow={vi.fn()}
      onLoadRuns={vi.fn(async () => [])}
      onDecideExternalApproval={onDecide}
      onOpenSession={vi.fn()}
    />,
  );
  return onDecide;
}

describe('approval card', () => {
  it('shows the item and the ask-first summary', async () => {
    renderScreen(makeJob({ pendingExternalApproval: pending }));
    expect(await screen.findByText('Issue #12: Fix the bug')).toBeInTheDocument();
    expect(screen.getByText('Opened by @alice')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: pending.url })).toHaveAttribute('href', pending.url);
    expect(screen.getByText("Others' GitHub items: ask first")).toBeInTheDocument();
    expect(screen.getByText('Waiting for your approval')).toBeInTheDocument();
  });

  it('handles a PR with no author and an unsafe link', async () => {
    renderScreen(
      makeJob({
        pendingExternalApproval: { ...pending, kind: 'pr', author: '', url: 'javascript:alert(1)' },
      }),
    );
    expect(await screen.findByText('PR #12: Fix the bug')).toBeInTheDocument();
    expect(screen.getByText('Unknown author')).toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  it.each([
    ['Approve', 'approve'],
    ['Reject', 'reject'],
  ])('sends the %s decision', async (button, decision) => {
    const onDecide = renderScreen(makeJob({ pendingExternalApproval: pending }));
    await act(async () => {
      fireEvent.click(await screen.findByRole('button', { name: button }));
    });
    expect(onDecide).toHaveBeenCalledWith('job-1', { key: 'o/r#12', decision });
  });

  it('shows the error in the feedback banner', async () => {
    renderScreen(
      makeJob({ pendingExternalApproval: pending }),
      vi.fn(async () => {
        throw new Error('No longer pending');
      }),
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(await screen.findByText('No longer pending')).toBeInTheDocument();
  });
});

describe('decision request', () => {
  const setup = (status: number, body: unknown) => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => ({
      ok: status < 400,
      status,
      json: async () => body,
    }));
    const client = new TillrClient(
      { host: '127.0.0.1', port: 1, token: 't' },
      { fetchImpl: fetchImpl as unknown as typeof fetch },
    );
    client.listSchedules = vi.fn(async () => ({ jobs: [makeJob()] }));
    client.connectSchedulesStream = vi.fn(() => ({ close: vi.fn() })) as never;
    return { client, fetchImpl, ...renderHook(() => useSchedules(client)) };
  };

  it('posts the decision and stores the returned job', async () => {
    const { result, fetchImpl } = setup(200, makeJob());
    await act(async () => {
      await result.current.decideExternalApproval('job-1', { key: 'o/r#12', decision: 'approve' });
    });
    expect(fetchImpl.mock.calls[0][0]).toContain('/api/schedules/job-1/external-approval');
    expect(fetchImpl.mock.calls[0][1]).toMatchObject({ method: 'POST' });
    expect(result.current.jobs).toHaveLength(1);
  });

  it('reloads the schedules on 409', async () => {
    const { result, client } = setup(409, { error: 'No longer pending' });
    await act(async () => {
      await expect(
        result.current.decideExternalApproval('job-1', { key: 'o/r#12', decision: 'reject' }),
      ).rejects.toThrow('No longer pending');
    });
    expect(client.listSchedules).toHaveBeenCalled();
  });
});

describe('approval notification', () => {
  const item = { kind: 'question' as const, scheduleId: 'job-1', sessionId: '' };

  it('is told apart from a chat question', () => {
    expect(isExternalApprovalNotification(item)).toBe(true);
    expect(isExternalApprovalNotification({ ...item, sessionId: 's1' })).toBe(false);
    expect(
      formatNotificationTitle({ ...item, agent: 'claude', projectName: 'p' } as never),
    ).toBe('Schedule · p (Approval needed)');
  });

  it('keeps the schedule id on tap', () => {
    const target = extractTapTarget({ ...item, agent: 'claude', cwd: '/x' });
    expect(target).toMatchObject({ scheduleId: 'job-1', kind: 'question' });
    expect(target?.sessionId).toBeUndefined();
  });
});
