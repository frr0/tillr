import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, renderHook, act, screen, waitFor, within } from '@testing-library/react';
import type {
  ConversationSummary,
  ScheduleJob,
  ScheduleRun,
  ScheduleStreamEvent,
} from '@tillr/shared';
import { ChatsDrawer } from '../src/components/ChatsDrawer';
import { Composer } from '../src/components/Composer';
import { ScheduleDetailPage } from '../src/components/ScheduleDetailPage';
import { ScheduleFormSheet } from '../src/components/ScheduleFormSheet';
import { SchedulesScreen } from '../src/screens/SchedulesScreen';
import { NewChatPage } from '../src/screens/NewChatPage';
import {
  DAY_NIGHT_WINDOWS,
  formatActionSummary,
  formatCandidateWeekly,
  formatClockTime,
  formatDurationMinutes,
  formatScheduleSubtitle,
  formatCardTrigger,
  formatTriggerSummary,
  formatWakeupReason,
  orchOutcomeInfo,
  parseCommaList,
  parseIssueNumberList,
} from '../src/schedules/scheduleFormat';
import { sortJobs, useSchedules } from '../src/hooks/useSchedules';
import type { TillrClient } from '../src/api/client';

const projects = [{ name: 'shellgui', path: '/home/u/shellgui' }];
const conversations: ConversationSummary[] = [
  {
    id: 'conv-1',
    agent: 'claude',
    title: 'Fix scheduler bug',
    cwd: '/home/u/shellgui',
    updatedAt: '2026-12-27T09:00:00Z',
    running: false,
  },
];

const makeJob = (over: Partial<ScheduleJob> = {}): ScheduleJob => ({
  id: 'job-1',
  name: 'Quota PR triage',
  trigger: {
    kind: 'quota_ready',
    bucket: 'agy:claude',
    minFiveHourPct: 20,
    requireWeeklyAvailable: true,
    waitForReset: true,
  },
  action: {
    kind: 'new_session',
    cwd: '/home/u/shellgui',
    agent: 'agy',
    prompt: 'Check PRs',
    permissionMode: 'auto',
  },
  missedPolicy: 'skip',
  status: 'waiting_quota',
  createdAt: '2026-12-27T08:00:00Z',
  updatedAt: '2026-12-27T08:30:00Z',
  quotaStatus: {
    remainingFiveHourPct: 0,
    resetsAt: '2026-12-27T03:15:00Z',
  },
  runCount: 1,
  ...over,
});

const makeRun = (over: Partial<ScheduleRun> = {}): ScheduleRun => ({
  id: 'run-1',
  jobId: 'job-1',
  status: 'completed',
  triggeredAt: '2026-12-27T08:30:00Z',
  completedAt: '2026-12-27T08:31:00Z',
  triggerReason: 'manual',
  ...over,
});

// The form is split into a root page and one page per section.
const openPage = (page: 'Trigger' | 'Action' | 'Options') => {
  const back = screen.queryByRole('button', { name: 'Back to schedule' });
  if (back) fireEvent.click(back);
  fireEvent.click(screen.getByRole('button', { name: new RegExp(`^${page}(?!s)`) }));
};
const openRoot = () => fireEvent.click(screen.getByRole('button', { name: 'Back to schedule' }));
const pick = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const openSection = (name: RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const openTab = (name: 'Status' | 'Settings' | 'History', root: HTMLElement = document.body) => {
  const dialog = within(root).queryByRole('dialog') ?? root;
  fireEvent.click(within(dialog).getByRole('tab', { name }));
};
const menuAction = (job: string, action: string, root: HTMLElement = document.body) => {
  fireEvent.click(within(root).getByRole('button', { name: `Actions for ${job}` }));
  fireEvent.click(within(root).getByRole('menuitem', { name: action }));
};

describe('useSchedules', () => {
  it('subscribes to schedules stream, handles live events, and closes on unmount', () => {
    let onEvent: ((ev: ScheduleStreamEvent) => void) | null = null;
    const close = vi.fn();
    const fakeClient = {
      connectSchedulesStream: vi.fn((handlers: { onEvent: (ev: ScheduleStreamEvent) => void }) => {
        onEvent = handlers.onEvent;
        return { close };
      }),
      listSchedules: vi.fn(async () => ({ jobs: [] })),
      createSchedule: vi.fn(),
      updateSchedule: vi.fn(),
      deleteSchedule: vi.fn(),
      pauseSchedule: vi.fn(),
      resumeSchedule: vi.fn(),
      runScheduleNow: vi.fn(),
      getScheduleRuns: vi.fn(),
    } as unknown as TillrClient;

    const { result, unmount } = renderHook(() => useSchedules(fakeClient));
    expect(fakeClient.connectSchedulesStream).toHaveBeenCalledTimes(1);

    act(() => {
      onEvent?.({ type: 'snapshot', jobs: [makeJob({ id: 'j1', name: 'One' })] });
    });
    expect(result.current.jobs).toHaveLength(1);

    act(() => {
      onEvent?.({ type: 'job_updated', job: makeJob({ id: 'j2', name: 'Two', status: 'scheduled' }) });
    });
    expect(result.current.jobs).toHaveLength(2);

    act(() => {
      onEvent?.({ type: 'run_updated', run: makeRun({ id: 'r1', jobId: 'j1' }) });
    });
    expect(result.current.runsByJob.j1).toHaveLength(1);

    act(() => {
      onEvent?.({ type: 'job_deleted', id: 'j1' });
    });
    expect(result.current.jobs.map((j) => j.id)).toEqual(['j2']);

    unmount();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('sortJobs sorts active upcoming jobs ascending by nextRunAt and history/paused descending', () => {
    const soon = makeJob({
      id: 'soon',
      status: 'scheduled',
      nextRunAt: '2026-12-27T11:00:00Z',
      updatedAt: '2026-12-27T08:00:00Z',
    });
    const later = makeJob({
      id: 'later',
      status: 'scheduled',
      nextRunAt: '2026-12-27T14:00:00Z',
      updatedAt: '2026-12-27T09:00:00Z',
    });
    const untimedActive = makeJob({
      id: 'untimed',
      status: 'waiting_quota',
      nextRunAt: undefined,
      updatedAt: '2026-12-27T10:00:00Z',
    });
    const olderPaused = makeJob({
      id: 'paused-old',
      status: 'paused',
      lastRunAt: '2026-12-26T08:00:00Z',
      updatedAt: '2026-12-26T08:00:00Z',
    });
    const newerDone = makeJob({
      id: 'done-new',
      status: 'completed',
      lastRunAt: '2026-12-27T09:30:00Z',
      updatedAt: '2026-12-27T09:30:00Z',
    });

    const sorted = sortJobs([olderPaused, later, untimedActive, newerDone, soon]);
    expect(sorted.map((j) => j.id)).toEqual([
      'soon',
      'later',
      'untimed',
      'done-new',
      'paused-old',
    ]);
  });
});

describe('ChatsDrawer Schedules section', () => {
  it('renders active/quota-waiting jobs with controls and View all link', () => {
    const waiting = makeJob({ id: 'j-wait', name: 'Waiting Job', status: 'waiting_quota' });
    const paused = makeJob({ id: 'j-pause', name: 'Paused Job', status: 'paused' });
    const onOpenSchedules = vi.fn();
    const onCreateSchedule = vi.fn();
    const onSelectSchedule = vi.fn();
    const onRunScheduleNow = vi.fn();
    const onClose = vi.fn();

    render(
      <ChatsDrawer
        open
        conversations={conversations}
        loading={false}
        schedules={[waiting, paused]}
        onClose={onClose}
        onNewChat={() => {}}
        onOpenConversation={() => {}}
        onRefresh={() => {}}
        onOpenSettings={() => {}}
        onOpenSchedules={onOpenSchedules}
        onCreateSchedule={onCreateSchedule}
        onSelectSchedule={onSelectSchedule}
        onRunScheduleNow={onRunScheduleNow}
      />,
    );

    expect(screen.getByText('Schedules')).toBeInTheDocument();
    expect(screen.getByLabelText('1 active schedules')).toHaveTextContent('1');
    expect(screen.getByText('Waiting Job')).toBeInTheDocument();
    expect(screen.getByText(/agy:claude · resets ~/)).toBeInTheDocument();
    expect(screen.queryByText('Paused Job')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Run Waiting Job now' }));
    expect(onRunScheduleNow).toHaveBeenCalledWith(waiting);

    fireEvent.click(screen.getByText('Waiting Job'));
    expect(onSelectSchedule).toHaveBeenCalledWith(waiting);

    fireEvent.click(screen.getByRole('button', { name: 'New schedule' }));
    expect(onCreateSchedule).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: /View all schedules/i }));
    expect(onOpenSchedules).toHaveBeenCalledTimes(1);

    // Collapsing hides items
    fireEvent.click(screen.getByRole('button', { name: /^Schedules/i }));
    expect(screen.queryByText('Waiting Job')).not.toBeInTheDocument();
  });
});

describe('ScheduleFormSheet', () => {
  it('defaults permissionMode to auto, warns on auto, and creates quota_ready payload', async () => {
    const onCreate = vi.fn(async (req) => makeJob({ name: req.name, trigger: req.trigger, action: req.action }));
    const onClose = vi.fn();

    render(
      <ScheduleFormSheet
        open
        onClose={onClose}
        projects={projects}
        onCreate={onCreate}
        onUpdate={vi.fn()}
      />,
    );

    openPage('Options');
    expect(screen.getByLabelText('Permission mode')).toHaveValue('auto');
    expect(screen.getByRole('status')).toHaveTextContent(/may block waiting for approval/i);

    openRoot();
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Nightly audit' } });
    openPage('Trigger');
    fireEvent.change(screen.getByLabelText('Quota bucket'), { target: { value: 'claude' } });
    openPage('Action');
    fireEvent.change(screen.getByLabelText('Prompt'), { target: { value: 'Run audit' } });
    openPage('Options');
    fireEvent.change(screen.getByLabelText('Missed-run policy'), { target: { value: 'run_now' } });

    // Switching to bypassPermissions hides the unattended approval warning
    fireEvent.change(screen.getByLabelText('Permission mode'), { target: { value: 'bypassPermissions' } });
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Permission mode'), { target: { value: 'auto' } });

    fireEvent.click(screen.getByRole('button', { name: 'Create schedule' }));

    await waitFor(() => {
      expect(onCreate).toHaveBeenCalledWith({
        name: 'Nightly audit',
        trigger: {
          kind: 'quota_ready',
          bucket: 'claude',
          minFiveHourPct: 20,
          requireWeeklyAvailable: true,
          waitForReset: true,
        },
        action: {
          kind: 'new_session',
          cwd: '/home/u/shellgui',
          agent: 'agy',
          prompt: 'Run audit',
          permissionMode: 'auto',
        },
        missedPolicy: 'run_now',
      });
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('supports one-shot, interval, cron, follow_up, and shell payloads and shows API errors', async () => {
    const onCreate = vi.fn().mockRejectedValueOnce(new Error('409 schedule is busy')).mockResolvedValue(makeJob());

    render(
      <ScheduleFormSheet
        open
        onClose={() => {}}
        projects={projects}
        activeSessionId="sess-live-42"
        activeSessionTitle="Live Refactor"
        onCreate={onCreate}
        onUpdate={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Cron shell' } });
    openPage('Trigger');
    pick('Recurring');
    fireEvent.change(screen.getByLabelText('Mode'), { target: { value: 'cron' } });
    fireEvent.click(screen.getByRole('button', { name: 'Weekdays 09:00' }));
    fireEvent.change(screen.getByLabelText('Timezone (IANA)'), {
      target: { value: 'Europe/Rome' },
    });

    openPage('Action');
    pick('Shell');
    fireEvent.change(screen.getByLabelText('Command'), { target: { value: 'npm test' } });
    fireEvent.change(screen.getByLabelText('Timeout (seconds)'), { target: { value: '120' } });

    fireEvent.click(screen.getByRole('button', { name: 'Create schedule' }));
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('409 schedule is busy');
    });
    expect(onCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        trigger: { kind: 'cron', expression: '0 9 * * 1-5', timezone: 'Europe/Rome' },
        action: { kind: 'shell', cwd: '/home/u/shellgui', command: 'npm test', timeoutMs: 120_000 },
      }),
    );

    // Interval + follow_up (uses real active live session ID, never conversation ID)
    // A save error without a field returns to the root page.
    openPage('Trigger');
    fireEvent.change(screen.getByLabelText('Mode'), { target: { value: 'interval' } });
    fireEvent.click(screen.getByRole('button', { name: '15m' }));
    openPage('Action');
    pick('Follow-up');
    expect(screen.queryByRole('button', { name: /Fix scheduler bug/ })).not.toBeInTheDocument();
    expect(screen.getByText(/active live session ID/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Use current session: Live Refactor/i }));
    fireEvent.change(screen.getByLabelText('Follow-up prompt'), { target: { value: 'Continue' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create schedule' }));

    await waitFor(() => {
      expect(onCreate).toHaveBeenLastCalledWith(
        expect.objectContaining({
          trigger: { kind: 'interval', everyMs: 900_000 },
          action: { kind: 'follow_up', sessionId: 'sess-live-42', prompt: 'Continue' },
        }),
      );
    });

    // One-shot preset chip
    openPage('Trigger');
    pick('One-shot');
    fireEvent.click(screen.getByRole('button', { name: '+2h' }));
    fireEvent.click(screen.getByRole('button', { name: 'Create schedule' }));
    await waitFor(() => {
      expect(onCreate).toHaveBeenLastCalledWith(
        expect.objectContaining({
          trigger: { kind: 'at', runAt: expect.stringMatching(/T.*Z$/) },
        }),
      );
    });
  });

  it('edit mode preserves hidden action fields and omits unchanged trigger/action on PATCH', async () => {
    const onUpdate = vi.fn(async (_id, req) => makeJob({ ...req }));
    const editingJob = makeJob({
      id: 'job-edit',
      name: 'Original Name',
      status: 'completed',
      trigger: {
        kind: 'quota_ready',
        bucket: 'agy:claude',
        minFiveHourPct: undefined,
        requireWeeklyAvailable: true,
        waitForReset: true,
      },
      action: {
        kind: 'new_session',
        cwd: '/home/u/shellgui',
        agent: 'native',
        prompt: 'Original prompt',
        permissionMode: 'auto',
        safeMode: true,
        worktree: true,
        browserTools: true,
        disableSkills: true,
        billingMode: 'local',
      },
    });

    const { rerender } = render(
      <ScheduleFormSheet
        open
        editingJob={editingJob}
        onClose={() => {}}
        projects={projects}
        onCreate={vi.fn()}
        onUpdate={onUpdate}
      />,
    );

    // Rename only: trigger and action must both be omitted
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Renamed job' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => {
      expect(onUpdate).toHaveBeenCalledWith('job-edit', { name: 'Renamed job' });
    });

    // Edit prompt + bucket: hidden fields preserved, minFiveHourPct stays undefined
    onUpdate.mockClear();
    rerender(
      <ScheduleFormSheet
        open={false}
        editingJob={editingJob}
        onClose={() => {}}
        projects={projects}
        onCreate={vi.fn()}
        onUpdate={onUpdate}
      />,
    );
    rerender(
      <ScheduleFormSheet
        open
        editingJob={editingJob}
        onClose={() => {}}
        projects={projects}
        onCreate={vi.fn()}
        onUpdate={onUpdate}
      />,
    );

    openPage('Trigger');
    expect(screen.getByLabelText('Minimum 5h quota remaining (%)')).toHaveValue(null);
    fireEvent.change(screen.getByLabelText('Quota bucket'), { target: { value: 'claude' } });
    openPage('Action');
    fireEvent.change(screen.getByLabelText('Prompt'), { target: { value: 'Updated prompt' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => {
      expect(onUpdate).toHaveBeenCalledWith('job-edit', {
        trigger: {
          kind: 'quota_ready',
          bucket: 'claude',
          requireWeeklyAvailable: true,
          waitForReset: true,
        },
        action: {
          kind: 'new_session',
          cwd: '/home/u/shellgui',
          agent: 'native',
          prompt: 'Updated prompt',
          permissionMode: 'auto',
          safeMode: true,
          worktree: true,
          browserTools: true,
          disableSkills: true,
          billingMode: 'local',
        },
      });
    });
    const sentTrigger = onUpdate.mock.calls[0][1].trigger;
    expect(sentTrigger).not.toHaveProperty('minFiveHourPct');
  });
});

describe('SchedulesScreen', () => {
  it('filters jobs, toggles pause/resume, runs now, deletes with confirmation, and shows run history actions', async () => {
    const activeJob = makeJob({ id: 'j-active', name: 'Active Job', status: 'scheduled', nextRunAt: '2026-12-28T09:00:00Z' });
    const pausedJob = makeJob({ id: 'j-paused', name: 'Paused Job', status: 'paused' });
    const doneJob = makeJob({ id: 'j-done', name: 'Shell Done', status: 'completed', action: { kind: 'shell', cwd: '/home/u/shellgui', command: 'echo ok' } });

    const onPause = vi.fn(async () => ({ ...activeJob, status: 'paused' as const }));
    const onResume = vi.fn(async () => ({ ...pausedJob, status: 'scheduled' as const }));
    const onRunNow = vi.fn(async () => makeRun({ jobId: 'j-active' }));
    const onDelete = vi.fn(async () => {});
    const onOpenSession = vi.fn();
    const onLoadRuns = vi.fn(async () => []);

    const runsByJob: Record<string, ScheduleRun[]> = {
      'j-active': [
        makeRun({ id: 'r-sess', jobId: 'j-active', sessionId: 'sess-123', status: 'completed' }),
      ],
      'j-done': [
        makeRun({ id: 'r-shell', jobId: 'j-done', exitCode: 0, output: 'hello from shell\nline 2' }),
      ],
    };

    render(
      <SchedulesScreen
        jobs={[activeJob, pausedJob, doneJob]}
        runsByJob={runsByJob}
        loading={false}
        projects={projects}
        onOpenDrawer={() => {}}
        onRefresh={() => {}}
        onCreate={vi.fn()}
        onUpdate={vi.fn()}
        onDelete={onDelete}
        onPause={onPause}
        onResume={onResume}
        onRunNow={onRunNow}
        onLoadRuns={onLoadRuns}
        onOpenSession={onOpenSession}
      />,
    );

    // Active tab shows only Active Job
    expect(screen.getByText('Active Job')).toBeInTheDocument();
    expect(screen.queryByText('Paused Job')).not.toBeInTheDocument();
    expect(screen.queryByText('Shell Done')).not.toBeInTheDocument();

    menuAction('Active Job', 'Pause');
    await waitFor(() => expect(onPause).toHaveBeenCalledWith('j-active'));

    fireEvent.click(screen.getByRole('button', { name: 'Actions for Active Job' }));
    await waitFor(() => expect(screen.getByRole('menuitem', { name: 'Run now' })).not.toBeDisabled());
    fireEvent.click(screen.getByRole('menuitem', { name: 'Run now' }));
    await waitFor(() => expect(onRunNow).toHaveBeenCalledWith('j-active'));

    // Open Active Job detail & click Open Session
    fireEvent.click(screen.getByText('Active Job'));
    expect(onLoadRuns).toHaveBeenCalledWith('j-active');
    openTab('History', screen.getByRole('dialog', { name: 'Active Job' }));
    const openBtn = await screen.findByRole('button', { name: /Open Session/i });
    fireEvent.click(openBtn);
    expect(onOpenSession).toHaveBeenCalledWith('sess-123', activeJob);

    // Switch to Paused tab and resume
    fireEvent.click(screen.getByRole('tab', { name: /Paused/ }));
    expect(screen.getByText('Paused Job')).toBeInTheDocument();
    menuAction('Paused Job', 'Resume');
    expect(onResume).toHaveBeenCalledWith('j-paused');

    // Switch to History tab, open shell run, expand output, and delete
    fireEvent.click(screen.getByRole('tab', { name: /History/ }));
    fireEvent.click(screen.getByText('Shell Done'));
    const dialog = screen.getByRole('dialog', { name: 'Shell Done' });
    openTab('History', dialog);
    expect(within(dialog).getByText('exit 0')).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: /View output/i }));
    expect(within(dialog).getByText(/hello from shell/)).toBeInTheDocument();

    menuAction('Shell Done', 'Delete', dialog);
    expect(onDelete).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('menuitem', { name: 'Confirm delete' }));
    await waitFor(() => {
      expect(onDelete).toHaveBeenCalledWith('j-done');
    });
  });

  it('shows a run with nothing to do as a dismissible notice in the list, not as an error', async () => {
    const onRunNow = vi.fn(async () => {
      throw Object.assign(new Error('No eligible open issues (checked 1, skipped 1)'), {
        code: 'no_eligible_issues',
        detail: '1 with an open PR',
      });
    });
    render(
      <SchedulesScreen
        jobs={[makeJob({ id: 'j', name: 'Worker', status: 'scheduled' })]}
        runsByJob={{}}
        loading={false}
        projects={projects}
        onOpenDrawer={() => {}}
        onRefresh={() => {}}
        onCreate={vi.fn()}
        onUpdate={vi.fn()}
        onDelete={vi.fn()}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onRunNow={onRunNow}
        onLoadRuns={vi.fn(async () => [])}
        onOpenSession={vi.fn()}
      />,
    );
    menuAction('Worker', 'Run now');
    expect(await screen.findByRole('status')).toHaveTextContent('Skipped: 1 with an open PR.');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss notice' }));
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('closes a preselected initialSelectedJobId detail sheet once without reopening', async () => {
    const job = makeJob({ id: 'j-pre', name: 'Preselected Job', status: 'scheduled' });
    let initialId: string | null = 'j-pre';
    const onConsumed = vi.fn(() => {
      initialId = null;
    });

    const { rerender } = render(
      <SchedulesScreen
        jobs={[job]}
        runsByJob={{}}
        loading={false}
        projects={projects}
        initialSelectedJobId={initialId}
        onInitialSelectedConsumed={onConsumed}
        onOpenDrawer={() => {}}
        onRefresh={() => {}}
        onCreate={vi.fn()}
        onUpdate={vi.fn()}
        onDelete={vi.fn()}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onRunNow={vi.fn()}
        onLoadRuns={vi.fn(async () => [])}
        onOpenSession={vi.fn()}
      />,
    );

    const dialog = await screen.findByRole('dialog', { name: 'Preselected Job' });
    expect(onConsumed).toHaveBeenCalledTimes(1);

    rerender(
      <SchedulesScreen
        jobs={[job]}
        runsByJob={{}}
        loading={false}
        projects={projects}
        initialSelectedJobId={initialId}
        onInitialSelectedConsumed={onConsumed}
        onOpenDrawer={() => {}}
        onRefresh={() => {}}
        onCreate={vi.fn()}
        onUpdate={vi.fn()}
        onDelete={vi.fn()}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onRunNow={vi.fn()}
        onLoadRuns={vi.fn(async () => [])}
        onOpenSession={vi.fn()}
      />,
    );

    fireEvent.click(within(dialog).getByRole('button', { name: 'Back to schedules' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Preselected Job' })).not.toBeInTheDocument();
    });
    expect(onConsumed).toHaveBeenCalledTimes(1);
  });
});

describe('Composer & NewChatPage quick schedule', () => {
  it('enables schedule clock button with draft and shows Run when quota resets chip', () => {
    const onSchedule = vi.fn();
    const onQuotaReset = vi.fn();

    render(
      <Composer
        running={false}
        onSend={() => {}}
        onStop={() => {}}
        onSchedule={onSchedule}
        quotaDepletedAction={{ label: 'Run when quota resets', onClick: onQuotaReset }}
      />,
    );

    const schedBtn = screen.getByRole('button', { name: 'Schedule message' });
    expect(schedBtn).toBeDisabled();

    fireEvent.change(screen.getByPlaceholderText('Message agent...'), {
      target: { value: 'Ship the feature' },
    });
    expect(schedBtn).not.toBeDisabled();
    fireEvent.click(schedBtn);
    expect(onSchedule).toHaveBeenCalledWith('Ship the feature');

    fireEvent.click(screen.getByRole('button', { name: 'Run when quota resets' }));
    expect(onQuotaReset).toHaveBeenCalledWith('Ship the feature');
  });

  it('NewChatPage surfaces Run when quota resets when agent quota is 0', () => {
    const onScheduleDraft = vi.fn();
    render(
      <NewChatPage
        projects={projects}
        quota={{
          agy: {
            fiveHourRemaining: 0,
            weeklyRemaining: 80,
            fiveHourResets: '2026-12-27T12:00:00Z',
            updatedAt: '2026-12-27T10:00:00Z',
          },
          claude: {
            fiveHourRemaining: 90,
            weeklyRemaining: 90,
            updatedAt: '2026-12-27T10:00:00Z',
          },
        }}
        loading={false}
        onOpenDrawer={() => {}}
        onRefresh={() => {}}
        onOpenSettings={() => {}}
        onStartChat={() => {}}
        onScheduleDraft={onScheduleDraft}
      />,
    );

    fireEvent.change(screen.getByPlaceholderText('Message agent...'), {
      target: { value: 'Run after reset' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Run when quota resets' }));
    expect(onScheduleDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        trigger: expect.objectContaining({
          kind: 'quota_ready',
          bucket: 'agy:gemini',
          minFiveHourPct: 20,
          requireWeeklyAvailable: true,
          waitForReset: true,
        }),
        action: expect.objectContaining({
          kind: 'new_session',
          agent: 'agy',
          cwd: '/home/u/shellgui',
          prompt: 'Run after reset',
          permissionMode: 'auto',
        }),
      }),
    );
  });
});

describe('quota_paced helpers, UI, and tests', () => {
  it('formats quota_paced trigger summaries, subtitles, wake-up reasons, durations, and CSV lists', () => {
    expect(
      formatTriggerSummary({
        kind: 'quota_paced',
        buckets: [
          { bucket: 'claude', enabled: true, priority: 1 },
          { bucket: 'agy:gemini', enabled: false, priority: 2 },
        ],
      }),
    ).toBe('Quota paced (1 bucket)');

    expect(
      formatTriggerSummary({
        kind: 'quota_paced',
        buckets: [
          { bucket: 'claude', enabled: false },
          { bucket: 'agy:gemini', enabled: false },
        ],
      }),
    ).toBe('Quota paced (2 buckets)');

    const nextIso = '2026-12-27T20:00:00Z';
    const expectedClock = formatClockTime(nextIso);
    const waitingJob = makeJob({
      status: 'waiting_quota',
      nextRunAt: nextIso,
      trigger: {
        kind: 'quota_paced',
        buckets: [
          { bucket: 'claude', enabled: true },
          { bucket: 'agy:gemini', enabled: true },
        ],
      },
      action: {
        kind: 'new_session',
        cwd: '/home/u/shellgui',
        agent: 'claude',
        prompt: '',
        issueWorker: { enabled: true },
      },
      quotaStatus: {
        reason: 'Below 35% reserve floor',
      },
    });
    expect(formatScheduleSubtitle(waitingJob)).toBe(
      `Waiting: Below 35% reserve floor · next ~${expectedClock} · Issue worker`,
    );

    const idleJob = makeJob({
      status: 'scheduled',
      nextRunAt: undefined,
      quotaStatus: undefined,
      trigger: {
        kind: 'quota_paced',
        buckets: [{ bucket: 'claude', enabled: true }],
      },
      action: {
        kind: 'new_session',
        cwd: '/home/u/shellgui',
        agent: 'claude',
        prompt: 'Audit',
      },
    });
    expect(formatScheduleSubtitle(idleJob)).toBe('Paced (1 bucket)');

    // The card neither doubles "Waiting" nor repeats the Issue worker badge.
    expect(
      formatCardTrigger({ ...waitingJob, quotaStatus: { reason: 'Waiting for Off-peak window' } }),
    ).toBe(`Waiting for Off-peak window · next ~${expectedClock}`);

    expect(formatDurationMinutes(45 * 60_000)).toBe('45m');
    expect(formatWakeupReason('quota_reset')).toBe('quota reset');
    expect(formatWakeupReason('window_transition')).toBe('window transition');
    expect(formatWakeupReason('concurrency_wait')).toBe('concurrency wait');
    expect(formatWakeupReason('poll_fallback')).toBe('poll');
    expect(parseCommaList(' bug, ready , , docs ')).toEqual(['bug', 'ready', 'docs']);
    expect(parseIssueNumberList('#12, 42, 12, abc, -3, 0, 99')).toEqual([12, 42, 99]);
  });

  it('creates a quota_paced + issueWorker job with Day/Night preset and optional prompt', async () => {
    const onCreate = vi.fn(async (req) => makeJob({ name: req.name, trigger: req.trigger, action: req.action }));
    const onClose = vi.fn();

    render(
      <ScheduleFormSheet
        open
        onClose={onClose}
        projects={projects}
        onCreate={onCreate}
        onUpdate={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Auto issue worker' } });
    openPage('Trigger');
    pick('Quota paced');

    // Populate Day/Night windows preset
    fireEvent.click(screen.getByRole('button', { name: 'Preset: Day/Night' }));
    openSection(/^Interactive/);
    openSection(/^Off-peak/);
    expect(screen.getByLabelText('Window 1 name')).toHaveValue('Interactive');
    expect(screen.getByLabelText('Window 2 name')).toHaveValue('Off-peak');

    // Configure bucket priority & effort
    fireEvent.change(screen.getByLabelText('claude priority'), { target: { value: '2' } });
    fireEvent.change(screen.getByLabelText('claude effort'), { target: { value: 'high' } });
    fireEvent.change(screen.getByLabelText('Timezone (IANA)'), { target: { value: 'Europe/Rome' } });

    // Action tabs Follow-up / Shell are disabled and the single Agent selector is hidden
    openPage('Action');
    expect(screen.getByRole('button', { name: 'Follow-up' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Shell' })).toBeDisabled();
    expect(screen.queryByLabelText('Agent')).not.toBeInTheDocument();
    expect(screen.getByText(/Agent is chosen dynamically by the quota planner/i)).toBeInTheDocument();
    openPage('Options');
    expect(screen.getByRole('switch', { name: 'Use isolated git worktree' })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    openPage('Action');

    // Enable GitHub Issue Worker -> prompt becomes optional
    fireEvent.click(screen.getByRole('switch', { name: 'Enable GitHub Issue Worker' }));
    expect(screen.getByLabelText('Extra instructions (optional)')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Repo (optional, owner/name)'), {
      target: { value: 'acme/app' },
    });
    fireEvent.change(screen.getByLabelText('Order'), { target: { value: 'newest' } });
    openSection(/^Filters/);
    fireEvent.change(screen.getByLabelText('Include labels'), { target: { value: 'ready, bug' } });
    fireEvent.change(screen.getByLabelText('Exclude labels'), { target: { value: 'blocked' } });
    fireEvent.change(screen.getByLabelText('Exclude keywords'), { target: { value: 'manual' } });
    fireEvent.change(screen.getByLabelText('Exclude issue #'), { target: { value: '#7, 15' } });

    fireEvent.click(screen.getByRole('button', { name: 'Create schedule' }));

    await waitFor(() => {
      expect(onCreate).toHaveBeenCalledWith({
        name: 'Auto issue worker',
        trigger: {
          kind: 'quota_paced',
          buckets: [
            { bucket: 'claude', enabled: true, priority: 2, effort: 'high' },
            { bucket: 'agy:gemini', enabled: true, priority: 1 },
          ],
          timezone: 'Europe/Rome',
          windows: DAY_NIGHT_WINDOWS,
          minDurationMs: 10 * 60_000,
          maxDurationMs: 45 * 60_000,
          gracePeriodMs: 3 * 60_000,
          maxConcurrentGlobal: 1,
        },
        action: {
          kind: 'new_session',
          cwd: '/home/u/shellgui',
          agent: 'claude',
          prompt: '',
          permissionMode: 'auto',
          worktree: true,
          issueWorker: {
            enabled: true,
            repo: 'acme/app',
            order: 'newest',
            skipWithOpenPr: true,
            includeLabels: ['ready', 'bug'],
            excludeLabels: ['blocked'],
            excludeKeywords: ['manual'],
            excludeNumbers: [7, 15],
          },
        },
        missedPolicy: 'skip',
      });
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('populates and updates an existing quota_paced job accurately', async () => {
    const onUpdate = vi.fn(async (_id, req) => makeJob({ ...req }));
    const existing = makeJob({
      id: 'job-paced',
      name: 'Paced Worker',
      trigger: {
        kind: 'quota_paced',
        buckets: [{ bucket: 'agy:claude', enabled: true, priority: 3, model: 'claude-sonnet', effort: 'medium' }],
        timezone: 'UTC',
        windows: [
          {
            name: 'Night',
            startTime: '22:00',
            endTime: '06:00',
            minFiveHourPct: 15,
            allowRun: true,
            allowExpiringSurplus: false,
          },
        ],
        minDurationMs: 15 * 60_000,
        maxDurationMs: 60 * 60_000,
        gracePeriodMs: 5 * 60_000,
        maxConcurrentGlobal: 2,
      },
      action: {
        kind: 'new_session',
        cwd: '/home/u/shellgui',
        agent: 'agy',
        prompt: 'Keep PRs small',
        permissionMode: 'bypassPermissions',
        worktree: true,
        issueWorker: {
          enabled: true,
          repo: 'acme/repo',
          order: 'oldest',
          skipWithOpenPr: false,
          includeLabels: ['good first issue'],
        },
      },
    });

    render(
      <ScheduleFormSheet
        open
        editingJob={existing}
        onClose={() => {}}
        projects={projects}
        onCreate={vi.fn()}
        onUpdate={onUpdate}
      />,
    );

    openPage('Trigger');
    openSection(/^Night/);
    openSection(/^Limits/);
    expect(screen.getByLabelText('Enable agy:claude bucket')).toBeChecked();
    expect(screen.getByLabelText('Enable claude bucket')).not.toBeChecked();
    expect(screen.getByLabelText('agy:claude priority')).toHaveValue(3);
    expect(screen.getByLabelText('agy:claude model')).toHaveValue('claude-sonnet');
    expect(screen.getByLabelText('agy:claude effort')).toHaveValue('medium');
    expect(screen.getByLabelText('Window 1 name')).toHaveValue('Night');
    expect(screen.getByLabelText('Min duration (min)')).toHaveValue(15);
    expect(screen.getByLabelText('Max duration (min)')).toHaveValue(60);
    expect(screen.getByLabelText('Grace period (min)')).toHaveValue(5);
    expect(screen.getByLabelText('Max concurrent')).toHaveValue(2);
    fireEvent.change(screen.getByLabelText('Max duration (min)'), { target: { value: '90' } });
    openPage('Action');
    openSection(/^Filters/);
    expect(screen.getByLabelText('Repo (optional, owner/name)')).toHaveValue('acme/repo');
    expect(screen.getByRole('switch', { name: 'Skip issues with open PR' })).toHaveAttribute(
      'aria-checked',
      'false',
    );
    expect(screen.getByLabelText('Include labels')).toHaveValue('good first issue');

    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => {
      expect(onUpdate).toHaveBeenCalledWith('job-paced', {
        trigger: {
          kind: 'quota_paced',
          buckets: [{ bucket: 'agy:claude', enabled: true, priority: 3, model: 'claude-sonnet', effort: 'medium' }],
          timezone: 'UTC',
          windows: [
            {
              name: 'Night',
              startTime: '22:00',
              endTime: '06:00',
              minFiveHourPct: 15,
              allowRun: true,
              allowExpiringSurplus: false,
            },
          ],
          minDurationMs: 15 * 60_000,
          maxDurationMs: 90 * 60_000,
          gracePeriodMs: 5 * 60_000,
          maxConcurrentGlobal: 2,
        },
      });
    });
  });

  it('renders scheduler decision panel, candidate rows, and run telemetry in ScheduleDetailPage', () => {
    const job = makeJob({
      id: 'job-paced-detail',
      name: 'Quota Paced Detail',
      status: 'waiting_quota',
      nextRunAt: '2026-12-27T20:00:00Z',
      trigger: {
        kind: 'quota_paced',
        buckets: [
          { bucket: 'claude', enabled: true },
          { bucket: 'agy:gemini', enabled: true },
        ],
      },
      action: {
        kind: 'new_session',
        cwd: '/home/u/shellgui',
        agent: 'claude',
        prompt: '',
        issueWorker: { enabled: true },
      },
      quotaStatus: {
        reason: 'Waiting for Off-peak window',
        decision: {
          shouldRun: false,
          reason: 'Waiting for Off-peak window',
          activeWindowName: 'Interactive',
          reserveFloorFiveHourPct: 35,
          nextWakeupAt: '2026-12-27T20:00:00Z',
          nextWakeupReason: 'window_transition',
          candidates: [
            {
              bucket: 'claude',
              eligible: false,
              fiveHourRemaining: 22,
              weeklyRemaining: 80,
              reason: 'Below 35% floor',
            },
            {
              bucket: 'agy:gemini',
              eligible: true,
              fiveHourRemaining: 65,
              weeklyRemaining: 90,
              expiringSurplus: true,
            },
          ],
        },
      },
    });

    const runs: ScheduleRun[] = [
      makeRun({
        id: 'run-paced-1',
        jobId: job.id,
        status: 'completed',
        selectedBucket: 'claude',
        computedMaxDurationMs: 45 * 60_000,
        issueNumber: 363,
        issueTitle: 'Quota-paced UI',
        decisionSummary: 'Selected claude (60% 5h left)',
        wrapUpSentAt: '2026-12-27T09:12:00Z',
        timedOut: true,
      }),
    ];

    render(
      <ScheduleDetailPage
        projects={projects}
        onUpdate={vi.fn()}
        job={job}
        runs={runs}
        onClose={() => {}}
        onLoadRuns={vi.fn(async () => runs)}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onRunNow={vi.fn()}
        onDelete={vi.fn()}
        onOpenSession={() => {}}
      />,
    );

    const decisionSection = screen.getByRole('region', { name: 'Scheduler decision' });
    expect(within(decisionSection).getByText('Waiting for Off-peak window')).toBeInTheDocument();
    expect(within(decisionSection).getByText(/Interactive · 35% 5h floor/)).toBeInTheDocument();
    expect(within(decisionSection).getByText(/window transition/)).toBeInTheDocument();
    expect(
      within(decisionSection).getByText(
        (_, el) => el?.tagName === 'SPAN' && /^5h 22% · week 80%/.test(el.textContent ?? ''),
      ),
    ).toBeInTheDocument();
    expect(within(decisionSection).queryByText(/ineligible/i)).not.toBeInTheDocument();
    expect(within(decisionSection).getByText('Below 35% floor')).toBeInTheDocument();
    expect(
      within(decisionSection).getByText(
        (_, el) =>
          el?.tagName === 'SPAN' && /5h 65% · week 90%.*· eligible$/.test(el.textContent ?? ''),
      ),
    ).toBeInTheDocument();
    expect(within(decisionSection).getByText(/· expiring ·/)).toBeInTheDocument();

    expect(screen.queryByText('Quota status')).not.toBeInTheDocument();
    openTab('History');
    expect(screen.getByText('#363 Quota-paced UI')).toBeInTheDocument();
    expect(screen.getByText('claude · cap 45m')).toBeInTheDocument();
    expect(
      screen.getByText(
        (_, el) => el?.tagName === 'P' && el.textContent === 'Selected claude (60% 5h left)',
      ),
    ).toBeInTheDocument();
    expect(screen.getByText('Wrap-up sent')).toBeInTheDocument();
    expect(screen.getByText('Timed out')).toBeInTheDocument();
  });

  it('hides the scheduler decision section without decision data', () => {
    render(
      <ScheduleDetailPage
        projects={projects}
        onUpdate={vi.fn()}
        job={makeJob({
          trigger: { kind: 'quota_paced', buckets: [] },
          action: { kind: 'orch', cwd: '/home/u/shellgui' },
          quotaStatus: undefined,
        })}
        runs={[]}
        onClose={() => {}}
        onLoadRuns={vi.fn(async () => [])}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onRunNow={vi.fn()}
        onDelete={vi.fn()}
        onOpenSession={() => {}}
      />,
    );
    expect(screen.queryByRole('region', { name: 'Scheduler decision' })).not.toBeInTheDocument();
  });

  it('shows Issue worker badge and waiting subtitle in SchedulesScreen', () => {
    const job = makeJob({
      id: 'j-paced',
      name: 'Nightly Worker',
      status: 'waiting_quota',
      nextRunAt: '2026-12-27T20:00:00Z',
      trigger: {
        kind: 'quota_paced',
        buckets: [{ bucket: 'claude', enabled: true }],
      },
      action: {
        kind: 'new_session',
        cwd: '/home/u/shellgui',
        agent: 'claude',
        prompt: '',
        issueWorker: { enabled: true },
      },
      quotaStatus: {
        reason: 'Low 5h quota',
      },
    });

    render(
      <SchedulesScreen
        jobs={[job]}
        runsByJob={{}}
        loading={false}
        projects={projects}
        onOpenDrawer={() => {}}
        onRefresh={() => {}}
        onCreate={vi.fn()}
        onUpdate={vi.fn()}
        onDelete={vi.fn()}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onRunNow={vi.fn()}
        onLoadRuns={vi.fn(async () => [])}
        onOpenSession={vi.fn()}
      />,
    );

    expect(screen.getByText(/Waiting: Low 5h quota/)).toBeInTheDocument();
    expect(screen.getByText('Issue worker')).toBeInTheDocument();
  });

  it('switching Edit trigger from quota_paced+issueWorker to cron emits action with issueWorker.enabled=false and preserved fields', async () => {
    const onUpdate = vi.fn(async (_id, req) => makeJob({ ...req }));
    const existing = makeJob({
      id: 'job-switch-cron',
      name: 'Switch to Cron',
      trigger: {
        kind: 'quota_paced',
        buckets: [{ bucket: 'claude', enabled: true, priority: 1 }],
      },
      action: {
        kind: 'new_session',
        cwd: '/home/u/shellgui',
        agent: 'claude',
        prompt: 'Check issues',
        permissionMode: 'auto',
        issueWorker: {
          enabled: true,
          repo: 'acme/app',
          order: 'newest',
          skipWithOpenPr: false,
          includeLabels: ['ready'],
          assignee: 'alice',
          milestone: 'v2',
          promptTemplate: 'Fix #{{number}}',
          noIssueRetryMs: 120_000,
        },
      },
    });

    render(
      <ScheduleFormSheet
        open
        editingJob={existing}
        onClose={() => {}}
        projects={projects}
        onCreate={vi.fn()}
        onUpdate={onUpdate}
      />,
    );

    openPage('Trigger');
    pick('Recurring');
    fireEvent.change(screen.getByLabelText('Mode'), { target: { value: 'cron' } });
    fireEvent.change(screen.getByLabelText('Cron expression (5 fields)'), {
      target: { value: '0 9 * * *' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => {
      expect(onUpdate).toHaveBeenCalledWith('job-switch-cron', {
        trigger: { kind: 'cron', expression: '0 9 * * *' },
        action: {
          kind: 'new_session',
          cwd: '/home/u/shellgui',
          agent: 'claude',
          prompt: 'Check issues',
          permissionMode: 'auto',
          issueWorker: {
            enabled: false,
            repo: 'acme/app',
            order: 'newest',
            skipWithOpenPr: false,
            includeLabels: ['ready'],
            assignee: 'alice',
            milestone: 'v2',
            promptTemplate: 'Fix #{{number}}',
            noIssueRetryMs: 120_000,
          },
        },
      });
    });
  });

  it('preserves disabled buckets and their custom fields when editing a quota_paced job', async () => {
    const onUpdate = vi.fn(async (_id, req) => makeJob({ ...req }));
    const existing = makeJob({
      id: 'job-disabled-bucket',
      name: 'Disabled Bucket Test',
      trigger: {
        kind: 'quota_paced',
        buckets: [
          { bucket: 'claude', enabled: true, priority: 1 },
          {
            bucket: 'agy:gemini',
            enabled: false,
            priority: 5,
            model: 'gemini-2.5-pro',
            effort: 'high',
            maxConcurrent: 1,
          },
        ],
        minDurationMs: 10 * 60_000,
        maxDurationMs: 45 * 60_000,
        gracePeriodMs: 3 * 60_000,
        maxConcurrentGlobal: 1,
      },
      action: {
        kind: 'new_session',
        cwd: '/home/u/shellgui',
        agent: 'claude',
        prompt: 'Keep working',
        permissionMode: 'auto',
      },
    });

    render(
      <ScheduleFormSheet
        open
        editingJob={existing}
        onClose={() => {}}
        projects={projects}
        onCreate={vi.fn()}
        onUpdate={onUpdate}
      />,
    );

    openPage('Trigger');
    openSection(/^Limits/);
    fireEvent.change(screen.getByLabelText('Max duration (min)'), { target: { value: '60' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => {
      expect(onUpdate).toHaveBeenCalledWith('job-disabled-bucket', {
        trigger: {
          kind: 'quota_paced',
          buckets: [
            { bucket: 'claude', enabled: true, priority: 1 },
            {
              bucket: 'agy:gemini',
              enabled: false,
              priority: 5,
              model: 'gemini-2.5-pro',
              effort: 'high',
              maxConcurrent: 1,
            },
          ],
          minDurationMs: 10 * 60_000,
          maxDurationMs: 60 * 60_000,
          gracePeriodMs: 3 * 60_000,
          maxConcurrentGlobal: 1,
        },
      });
    });
  });

  it('rejects repo starting with "-" via tightened GH_REPO_RE and keeps worktree unchanged on edit trigger switch', async () => {
    const onCreate = vi.fn();
    const { rerender } = render(
      <ScheduleFormSheet
        open
        onClose={() => {}}
        projects={projects}
        onCreate={onCreate}
        onUpdate={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Bad Repo' } });
    openPage('Trigger');
    pick('Quota paced');
    openPage('Action');
    fireEvent.click(screen.getByRole('switch', { name: 'Enable GitHub Issue Worker' }));
    fireEvent.change(screen.getByLabelText('Repo (optional, owner/name)'), {
      target: { value: '-owner/repo' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create schedule' }));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(
        'Repository must be in "owner/name" format.',
      );
    });
    expect(onCreate).not.toHaveBeenCalled();

    // Edit mode: switching non-paced job with worktree=undefined to quota_paced does not flip worktree on
    const existingNoWorktree = makeJob({
      id: 'job-no-wt',
      name: 'No Worktree',
      trigger: { kind: 'quota_ready', bucket: 'claude' },
      action: {
        kind: 'new_session',
        cwd: '/home/u/shellgui',
        agent: 'claude',
        prompt: 'Audit',
        permissionMode: 'auto',
      },
    });
    rerender(
      <ScheduleFormSheet
        open
        editingJob={existingNoWorktree}
        onClose={() => {}}
        projects={projects}
        onCreate={vi.fn()}
        onUpdate={vi.fn()}
      />,
    );
    openPage('Trigger');
    pick('Quota paced');
    openPage('Options');
    expect(screen.getByRole('switch', { name: 'Use isolated git worktree' })).toHaveAttribute(
      'aria-checked',
      'false',
    );
  });
});

describe('orch schedules', () => {
  const renderForm = (props: Partial<Parameters<typeof ScheduleFormSheet>[0]> = {}) => {
    const onCreate = vi.fn(async (req) => makeJob({ ...req }));
    const onUpdate = vi.fn(async (_id, req) => makeJob({ ...req }));
    render(
      <ScheduleFormSheet
        open
        onClose={() => {}}
        projects={projects}
        onCreate={onCreate}
        onUpdate={onUpdate}
        {...props}
      />,
    );
    return { onCreate, onUpdate };
  };
  const nameIt = () =>
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Orch nightly' } });
  const orchJob = (over: Partial<ScheduleJob> = {}) =>
    makeJob({
      id: 'job-orch',
      trigger: {
        kind: 'quota_paced',
        buckets: [],
        timezone: 'Europe/Rome',
        windows: [{ name: 'Night', startTime: '22:00', endTime: '06:00', minFiveHourPct: 15 }],
        minDurationMs: 10 * 60_000,
        maxDurationMs: 45 * 60_000,
        gracePeriodMs: 3 * 60_000,
        maxConcurrentGlobal: 1,
      },
      action: { kind: 'orch', cwd: '/home/u/shellgui', maxIssues: 4 },
      ...over,
    });

  it('creates an orch job with the stepper value and no session fields', async () => {
    const { onCreate } = renderForm();
    nameIt();
    openPage('Action');
    pick('Orch');
    expect(screen.queryByLabelText('Prompt')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Decrease max issues' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Increase max issues' }));
    expect(screen.getByText(/orch run --max 2/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Create schedule' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalled());
    expect(onCreate.mock.calls[0][0].action).toEqual({
      kind: 'orch',
      cwd: '/home/u/shellgui',
      maxIssues: 2,
    });
  });

  it('sends empty buckets for quota_paced orch and requires them again for new sessions', async () => {
    const { onCreate } = renderForm();
    nameIt();
    openPage('Action');
    pick('Orch');
    openPage('Trigger');
    pick('Quota paced');
    expect(screen.queryByLabelText('Enable claude bucket')).not.toBeInTheDocument();
    openPage('Action');
    expect(screen.getByRole('button', { name: 'Orch' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Shell' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Follow-up' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Create schedule' }));
    await waitFor(() => expect(onCreate).toHaveBeenCalled());
    expect(onCreate.mock.calls[0][0].trigger).toMatchObject({ kind: 'quota_paced', buckets: [] });

    pick('New session');
    openPage('Trigger');
    for (const box of screen.getAllByRole('switch', { name: /^Enable .* bucket$/ })) {
      if (box.getAttribute('aria-checked') === 'true') fireEvent.click(box);
    }
    openPage('Action');
    fireEvent.change(screen.getByLabelText('Prompt'), { target: { value: 'Go' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create schedule' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Enable at least one quota bucket.');
  });

  it('prefills an orch job and preserves trigger settings on edit', async () => {
    const { onUpdate } = renderForm({ editingJob: orchJob() });
    openPage('Action');
    expect(screen.getByLabelText('Repository *')).toHaveValue('/home/u/shellgui');
    expect(screen.getByLabelText('Max issues value')).toHaveTextContent('4');
    openPage('Trigger');
    openSection(/^Limits/);
    fireEvent.change(screen.getByLabelText('Max duration (min)'), { target: { value: '60' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(onUpdate).toHaveBeenCalled());
    const patch = onUpdate.mock.calls[0][1];
    expect(patch.action).toBeUndefined();
    expect(patch.trigger).toMatchObject({
      buckets: [],
      timezone: 'Europe/Rome',
      maxDurationMs: 60 * 60_000,
      windows: [{ name: 'Night', startTime: '22:00', endTime: '06:00', minFiveHourPct: 15 }],
    });
  });

  it('rewrites the trigger buckets when a paced orch job becomes a new session', async () => {
    const { onUpdate } = renderForm({ editingJob: orchJob() });
    openPage('Action');
    pick('New session');
    fireEvent.change(screen.getByLabelText('Prompt'), { target: { value: 'Go' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(onUpdate).toHaveBeenCalled());
    const patch = onUpdate.mock.calls[0][1];
    expect(patch.action.kind).toBe('new_session');
    expect(patch.trigger.buckets.length).toBeGreaterThan(0);
  });

  it('shows daemon 400 errors in the form', async () => {
    const message = 'orch overlaps an issue-worker schedule on this repository';
    renderForm({
      onCreate: vi.fn(async () => {
        throw new Error(message);
      }),
    });
    nameIt();
    openPage('Action');
    pick('Orch');
    fireEvent.click(screen.getByRole('button', { name: 'Create schedule' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
  });

  it('formats subtitles and outcome badges', () => {
    const job = orchJob({ quotaStatus: undefined, nextRunAt: undefined });
    expect(formatActionSummary(job.action)).toBe('Orch \u00b7 shellgui (max 4)');
    expect(formatTriggerSummary(job.trigger)).toBe('Quota paced');
    expect(formatScheduleSubtitle(job)).toBe('Quota paced');
    const soon = new Date(Date.now() + 3_600_000).toISOString();
    expect(formatScheduleSubtitle(orchJob({ quotaStatus: undefined, nextRunAt: soon }))).toBe(
      `Quota paced \u00b7 next ~${formatClockTime(soon)}`,
    );
    // The timing line keeps showing the next run, as for every other action.
    const nextRunAt = new Date(Date.now() + 3_600_000).toISOString();
    const recurring = orchJob({
      status: 'scheduled',
      nextRunAt,
      trigger: { kind: 'interval', everyMs: 3_600_000 },
    });
    expect(formatScheduleSubtitle(recurring)).toBe(
      formatScheduleSubtitle({ ...recurring, action: { kind: 'shell', cwd: '/x', command: 'ls' } }),
    );
    expect(formatScheduleSubtitle(recurring)).not.toContain('Orch');
    expect(orchOutcomeInfo('auto_merge')).toEqual({ label: 'Auto-merge', tone: 'green' });
    expect(orchOutcomeInfo('ci_timeout')).toEqual({ label: 'CI timeout', tone: 'amber' });
    expect(orchOutcomeInfo('review_error')).toEqual({ label: 'Review error', tone: 'red' });
    expect(orchOutcomeInfo('brand_new')).toEqual({ label: 'Brand new', tone: 'neutral' });
  });

  it('renders run history badges and only safe links', () => {
    const runs = [
      makeRun({
        id: 'r1',
        jobId: 'job-orch',
        orchOutcome: 'mixed',
        orchItems: [
          {
            issueNumber: 7,
            issueUrl: 'https://github.com/a/b/issues/7',
            prNumber: 8,
            prUrl: 'https://github.com/a/b/pull/8',
            outcome: 'merged',
          },
          { issueNumber: 9, issueUrl: 'javascript:alert(1)', outcome: 'parked', reason: 'No CI' },
        ],
      }),
      makeRun({ id: 'r2', jobId: 'job-orch', orchOutcome: 'deferred_locked', exitCode: 2 }),
    ];
    render(
      <ScheduleDetailPage
        projects={projects}
        onUpdate={vi.fn()}
        job={orchJob()}
        runs={runs}
        onClose={() => {}}
        onLoadRuns={vi.fn(async () => runs)}
        onPause={vi.fn()}
        onResume={vi.fn()}
        onRunNow={vi.fn()}
        onDelete={vi.fn()}
        onOpenSession={() => {}}
      />,
    );
    openTab('History');
    expect(screen.getByRole('link', { name: '#7' })).toHaveAttribute(
      'href',
      'https://github.com/a/b/issues/7',
    );
    expect(screen.getByRole('link', { name: 'PR #8' })).toHaveAttribute('target', '_blank');
    expect(screen.queryByRole('link', { name: '#9' })).not.toBeInTheDocument();
    expect(screen.getByText('#9')).toBeInTheDocument();
    expect(screen.getAllByText('→')).toHaveLength(1);
    expect(screen.getByText('Merged')).toHaveAttribute('data-tone', 'green');
    expect(screen.getByText('Parked')).toHaveAttribute('data-tone', 'amber');
    expect(screen.getByText('No CI')).toBeInTheDocument();
    expect(screen.getByText('Deferred (locked)')).toHaveAttribute('data-tone', 'neutral');
    expect(screen.getByText('exit 2').className).not.toContain('red');
  });
});

describe('formatCandidateWeekly', () => {
  const now = Date.parse('2026-12-14T10:00:00Z');

  it('shows weekly share, time to reset and pace when known', () => {
    expect(
      formatCandidateWeekly(
        { weeklyRemaining: 14, weeklyResetsAt: '2026-12-16T21:00:00Z', weeklyPaceRatio: 0.4 },
        now,
      ),
    ).toBe('week 14% · resets 2d 11h · pace 0.40x');
  });

  it('omits unknown or past parts', () => {
    expect(
      formatCandidateWeekly({ weeklyRemaining: 80, weeklyResetsAt: '2026-12-14T09:00:00Z' }, now),
    ).toBe('week 80%');
    expect(formatCandidateWeekly({}, now)).toBe('');
  });
});
