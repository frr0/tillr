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
import { ScheduleFormSheet } from '../src/components/ScheduleFormSheet';
import { SchedulesScreen } from '../src/screens/SchedulesScreen';
import { NewChatPage } from '../src/screens/NewChatPage';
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

    expect(screen.getByLabelText('Permission mode')).toHaveValue('auto');
    expect(screen.getByRole('status')).toHaveTextContent(/may block waiting for approval/i);

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Nightly audit' } });
    fireEvent.change(screen.getByLabelText('Quota bucket'), { target: { value: 'claude' } });
    fireEvent.change(screen.getByLabelText('Prompt'), { target: { value: 'Run audit' } });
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
    fireEvent.click(screen.getByRole('tab', { name: 'Recurring' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cron' }));
    fireEvent.click(screen.getByRole('button', { name: 'Weekdays 09:00' }));
    fireEvent.change(screen.getByLabelText('Timezone (optional IANA)'), {
      target: { value: 'Europe/Rome' },
    });

    fireEvent.click(screen.getByRole('tab', { name: 'Shell' }));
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
    fireEvent.click(screen.getByRole('button', { name: 'Interval' }));
    fireEvent.click(screen.getByRole('button', { name: '15m' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Follow-up' }));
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
    fireEvent.click(screen.getByRole('tab', { name: 'One-shot' }));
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

    expect(screen.getByLabelText('Minimum 5h quota remaining (%)')).toHaveValue(null);
    fireEvent.change(screen.getByLabelText('Quota bucket'), { target: { value: 'claude' } });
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

    fireEvent.click(screen.getByRole('button', { name: 'Pause Active Job' }));
    await waitFor(() => expect(onPause).toHaveBeenCalledWith('j-active'));

    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Run Active Job now' })).not.toBeDisabled(),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Run Active Job now' }));
    await waitFor(() => expect(onRunNow).toHaveBeenCalledWith('j-active'));

    // Open Active Job detail & click Open Session
    fireEvent.click(screen.getByText('Active Job'));
    expect(onLoadRuns).toHaveBeenCalledWith('j-active');
    const openBtn = await screen.findByRole('button', { name: /Open Session/i });
    fireEvent.click(openBtn);
    expect(onOpenSession).toHaveBeenCalledWith('sess-123', activeJob);

    // Switch to Paused tab and resume
    fireEvent.click(screen.getByRole('tab', { name: /Paused/ }));
    expect(screen.getByText('Paused Job')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Resume Paused Job' }));
    expect(onResume).toHaveBeenCalledWith('j-paused');

    // Switch to History tab, open shell run, expand output, and delete
    fireEvent.click(screen.getByRole('tab', { name: /History/ }));
    fireEvent.click(screen.getByText('Shell Done'));
    const dialog = screen.getByRole('dialog', { name: 'Shell Done' });
    expect(within(dialog).getByText('exit 0')).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: /View output/i }));
    expect(within(dialog).getByText(/hello from shell/)).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm delete' }));
    await waitFor(() => {
      expect(onDelete).toHaveBeenCalledWith('j-done');
    });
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

    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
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
